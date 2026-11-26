# Targets:
#   development (default, docker compose)  Vite dev server with hot reload
#   production  (Kubernetes)               static build served by unprivileged nginx
#
# Vite inlines VITE_* at build time, so production builds take them as build args. The
# defaults fit a single host behind the load balancer: the SPA, /api and /socket.io all on
# the same origin (no CORS, one TLS certificate, cookies-free bearer tokens).
#   docker build -f configuration/frontend_conf/Dockerfile --target production -t nodejs-react-frontend:1.0.0 .
ARG NODE_IMAGE=node:24.22.3-alpine3.24

# =========================
# Production build
# =========================
FROM ${NODE_IMAGE} AS build

WORKDIR /app

COPY react-frontend/package.json react-frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY react-frontend/. .

ARG VITE_API_URL=/api
ARG VITE_REALTIME_URL=/
# WebSocket only: several realtime replicas behind the load balancer need no sticky sessions
ARG VITE_REALTIME_TRANSPORTS=websocket
ARG VITE_APP_THEME=
ARG VITE_APP_THEMES=
ARG VITE_THEME_HOSTS=
ENV VITE_API_URL=$VITE_API_URL \
    VITE_REALTIME_URL=$VITE_REALTIME_URL \
    VITE_REALTIME_TRANSPORTS=$VITE_REALTIME_TRANSPORTS \
    VITE_APP_THEME=$VITE_APP_THEME \
    VITE_APP_THEMES=$VITE_APP_THEMES \
    VITE_THEME_HOSTS=$VITE_THEME_HOSTS

# Type-checks, then bundles into dist/
RUN npm run build

# =========================
# Production image: static files only, nginx as uid 101 on port 8080
# =========================
FROM nginxinc/nginx-unprivileged:1.31.7-alpine AS production

COPY configuration/frontend_conf/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 8080

# =========================
# Development image (docker compose; the last stage, so it stays the default)
# =========================
FROM ${NODE_IMAGE} AS development

WORKDIR /app

COPY react-frontend/package*.json ./
RUN npm install --no-audit --no-fund

COPY react-frontend/. .

EXPOSE 5173

CMD ["npm", "run", "dev"]
