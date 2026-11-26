# Single source of truth for the runtime: latest Node.js 24 LTS on Alpine 3.24.
# Node 24 runs the TypeScript sources directly (type stripping), so there is no build step.
#
# Targets:
#   development (default, docker compose)  dev dependencies included, sources bind-mounted
#   production  (Kubernetes)               runtime dependencies only, sources baked in and
#                                          owned by root, so the app cannot modify itself
#     docker build -f configuration/app_conf/Dockerfile --target production -t nodejs-react-app:1.0.0 .
ARG NODE_IMAGE=node:24.22.3-alpine3.24

# =========================
# Dependencies (all, for development, tests and type-checking)
# =========================
FROM ${NODE_IMAGE} AS deps

WORKDIR /app

# Only the manifests: this layer is reused until the dependencies change
COPY nodejs-app/package.json nodejs-app/package-lock.json ./

RUN npm ci --no-audit --no-fund

# =========================
# Dependencies (runtime only)
# =========================
FROM ${NODE_IMAGE} AS prod-deps

WORKDIR /app

COPY nodejs-app/package.json nodejs-app/package-lock.json ./

RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# =========================
# Production image
# =========================
FROM ${NODE_IMAGE} AS production

ENV NODE_ENV=production \
    APP_ENV=production

WORKDIR /app

# Root-owned and read-only for the runtime user; nothing is written inside /app at runtime
COPY --from=prod-deps /app/node_modules ./node_modules
COPY nodejs-app/package.json nodejs-app/package-lock.json ./
COPY nodejs-app/src ./src

COPY configuration/app_conf/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/entrypoint.sh

# uid 1000 (the image's "node" user); Kubernetes runs it with runAsNonRoot
USER node

# API (serve) and websockets (realtime)
EXPOSE 3000 6001

ENTRYPOINT ["entrypoint.sh"]
CMD ["serve"]

# =========================
# Development image (docker compose; the last stage, so it stays the default)
# =========================
FROM ${NODE_IMAGE} AS development

WORKDIR /app

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node nodejs-app/ .

COPY configuration/app_conf/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    # The named node_modules volume is seeded from this directory with this ownership
    && chown node:node /app /app/node_modules

# uid 1000, like the host user: bind-mounted files stay owned by you
USER node

# API (nodejs-app) and websockets (realtime)
EXPOSE 3000 6001

ENTRYPOINT ["entrypoint.sh"]
CMD ["serve"]
