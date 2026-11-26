# Kubernetes

Kustomize manifests for running the stack horizontally scaled behind a load balancer.

```
                       ┌───────────────── Gateway "web" (Gateway API, Envoy Gateway) ─────────────────┐
  browser ── HTTPS ──▶ │  /socket.io/*  ──▶ realtime  (Socket.IO, 2–6 pods, WebSocket only)          │
  (one origin)         │  /api/*        ──▶ api       (Fastify, 2–10 pods, stateless)                  │
                       │  /*            ──▶ frontend  (nginx, static SPA, 2 pods)                      │
                       └───────────────────────────────────────────────────────────────────────────────┘
                                   api ──publish (Redis emitter)──▶ Redis pub/sub ──▶ every realtime pod
                                   api, realtime ──▶ PostgreSQL (users, ACL)  ·  Redis (cache, rate limits)
```

| Directory | What it is |
| --- | --- |
| `base/` | API, realtime, frontend, Gateway + HTTPRoute, NetworkPolicies, PDBs, HPAs. No database. |
| `overlays/local/` | kind / minikube / k3d: adds in-cluster PostgreSQL, Redis, Mailpit and a Job seeding 100 000 members. |
| `overlays/production/` | Managed PostgreSQL / Redis over TLS, HTTPS listener + HTTP→HTTPS redirect, real client IPs. |

## How the pieces scale

**API**: stateless. Bearer tokens are signed, and the ACL cache, rate limits and directory totals live in Redis, so any pod can serve any request. Pods scale on CPU (HPA). Each new pod first runs `migrate` as an init container. Concurrent runs serialise on a PostgreSQL advisory lock, so migrations must be backward compatible (expand, then contract) because old pods keep serving during a rollout. Scheduled tasks hold advisory locks too, so they run once however many pods there are.

**Realtime (WebSocket pub/sub across replicas)**:
- The **Redis adapter** shares rooms and presence between realtime pods. The API publishes once through the **Redis emitter**, and every pod delivers the event to its own sockets.
- Transport is **WebSocket only** on both ends (`REALTIME_TRANSPORTS` and `VITE_REALTIME_TRANSPORTS`). One client is one TCP connection to one pod, so the load balancer needs **no sticky sessions**. HTTP long-polling would spread one session over many requests and break without them.
- A pod that shuts down (rollout, scale-down, node drain) fails readiness, waits 10 s for endpoints to update, then closes its sockets. Clients reconnect after a random 1–5 s delay, so there is no thundering herd. They land on another pod and re-authorise every channel.

**Large lists (100 000+ members)**:
- **Indexes**: `users (tenant_id, name, id)` and trigram GIN indexes for `ILIKE '%term%'`.
- **Selects**: column-limited, so password hashes are never read for lists.
- **Pagination**: page-number requests use a deferred join (index-only OFFSET). Infinite scroll uses keyset (`?cursor=`) pagination.
- **Counts**: list totals are cached in Redis and invalidated by a per-workspace version.

Measured on 50 000 members in one workspace:

| Query | Time |
| --- | --- |
| Page 3 000 (OFFSET 45 000) | 8 ms |
| A keyset page | 0.06 ms |
| A search count | 7.5 ms |

## Security baseline

- **Pod Security Admission `restricted`** on the namespace. Every pod runs non-root with a read-only root filesystem, with all capabilities dropped, no privilege escalation and the RuntimeDefault seccomp profile.
- **No Kubernetes API credentials** in any pod (`automountServiceAccountToken: false`, no RBAC).
- **Default-deny NetworkPolicies.** Only the Gateway's proxies reach the app pods. Only app pods (label `nodejs-react/db-client`) reach PostgreSQL and Redis. Only the API reaches SMTP.
- **`TRUSTED_PROXIES` set to the pod CIDR.** Only the Gateway hop's `X-Forwarded-For` is trusted, so clients can't spoof their IP past the per-IP rate limits. Production sets `externalTrafficPolicy: Local` so the real client address reaches Envoy.
- **WebSocket hardening** (application):
  - Origin allow-list (`REALTIME_ALLOWED_ORIGINS`, never `*` here).
  - Bearer-token handshake with per-IP and per-user connection rate limits, counted cluster-wide in Redis.
  - Every channel is authorised on subscribe.
  - Sockets close when the token expires, and on logout, password reset or removal, on whichever pod holds them.
  - Role and audience changes re-check every pod's subscriptions.
  - Per-socket budgets for channels, subscribes and client events.
- **Secrets** only in the `app-secrets` Secret, generated from a gitignored `secrets.env`. Production should create it from an external secret store instead.

## Local cluster (kind)

Prerequisites: Docker, [kind](https://kind.sigs.k8s.io), kubectl ≥ 1.30.

```sh
# 1. Cluster + Gateway API controller (Envoy Gateway, which also installs the Gateway API CRDs)
kind create cluster --name nodejs-react
kubectl apply --server-side -f https://github.com/envoyproxy/gateway/releases/download/v1.5.1/install.yaml
kubectl wait --timeout=5m -n envoy-gateway-system deployment/envoy-gateway --for=condition=Available
kubectl apply -f - <<'EOF'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
EOF

# 2. Production images, loaded into the cluster (no registry needed)
docker build -f configuration/app_conf/Dockerfile --target production -t nodejs-react-app:local .
docker build -f configuration/frontend_conf/Dockerfile --target production -t nodejs-react-frontend:local .
kind load docker-image nodejs-react-app:local nodejs-react-frontend:local --name nodejs-react

# 3. Secrets (once) and the stack
./k8s/overlays/local/generate-secrets.sh
kubectl apply -k k8s/overlays/local
kubectl -n nodejs-react wait --timeout=10m --for=condition=complete job/seed     # demo data + 100 000 members
kubectl -n nodejs-react get pods

# 4. Open it through the load balancer
kubectl -n envoy-gateway-system port-forward \
  "$(kubectl -n envoy-gateway-system get svc -o name \
      -l gateway.envoyproxy.io/owning-gateway-name=web,gateway.envoyproxy.io/owning-gateway-namespace=nodejs-react)" 8080:80
# → http://localhost:8080   (emails: kubectl -n nodejs-react port-forward svc/mailpit 8025)
```

Checks worth running:

```sh
# Every realtime pod subscribes to the shared Redis pub/sub: the count equals the realtime replicas
kubectl -n nodejs-react exec statefulset/redis -- redis-cli pubsub numsub 'socket.io-request#/#'

# Scale the websocket tier and watch clients spread / reconnect
kubectl -n nodejs-react scale deployment/realtime --replicas=4

# HPAs need metrics-server (not part of kind):
#   kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
#   (on kind add --kubelet-insecure-tls to its args)
kubectl -n nodejs-react get hpa
```

## Production

1. **Images**: build both with `--target production`, push them, and set `images:` in `overlays/production/kustomization.yaml` (prefer digests over tags).
2. **Data stores**:
   - **PostgreSQL**: managed, with a replica and backups. Set `DB_SSLMODE=verify-full`, plus `DB_SSL_CA` if its CA is not public (mount the bundle file).
   - **Redis**: managed, as a primary with automatic failover. It must **not** be Redis Cluster mode, because the Socket.IO adapter uses classic pub/sub. Set `REDIS_TLS=true`, plus `REDIS_USERNAME` for ACL users.
3. **Connection budget**: the formula is `api maxReplicas × DB_POOL_MAX + realtime maxReplicas × 5 + jobs`. The defaults give about 135, which must be less than `max_connections`. Go beyond that with PgBouncer in transaction mode.
4. **Hostname, TLS and network**:
   - Replace `app.example.com` throughout.
   - The Gateway's HTTPS listener expects the TLS Secret `web-tls`. The `cert-manager.io/cluster-issuer` annotation issues it when cert-manager runs with Gateway API support. Remove the annotation if you provide the Secret yourself.
   - Set `TRUSTED_PROXIES` to the cluster's pod CIDR.
5. **Secrets**: create `app-secrets` from your secret store (External Secrets Operator, Sealed Secrets or the cloud's CSI driver). Otherwise fill `overlays/production/secrets.env` from the example file.
6. **Gateway controller**: the manifests assume Envoy Gateway ≥ 1.2 (`gatewayClassName: eg`). `envoyproxy.yaml` adds two proxy replicas and keeps the client IP. With another Gateway API implementation (Istio, Cilium, NGINX Gateway Fabric, a cloud controller), change three things:
   - `gatewayClassName`
   - the namespace allowed by the `allow-from-gateway` NetworkPolicy
   - drop `envoyproxy.yaml` and its `parametersRef` patch.
7. **DNS policy**: if the cluster uses NodeLocal DNSCache (link-local 169.254.20.10), extend the `allow-dns` NetworkPolicy to it.
8. **Seeding**: there is no seed Job in production. Run `users:seed` by hand only on a staging cluster (`--force` is required with `APP_ENV=production`).

```sh
kubectl apply -k k8s/overlays/production
kubectl -n nodejs-react rollout status deployment/api deployment/realtime deployment/frontend
```
