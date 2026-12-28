# syntax=docker/dockerfile:1.10

ARG NODE_BASE=node@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d
ARG NGINX_BASE=nginx/nginx-unprivileged@sha256:91ef99031c8597c197829080207d8c44cf057ec0f9bbd3b1bfe5824281b4900c

# ==============================
# Stage 1: React build
# ==============================
FROM ${NODE_BASE} AS build

WORKDIR /app

COPY package.json package-lock.json ./

RUN --mount=type=cache,id=restaurant-frontend-npm,target=/root/.npm,sharing=locked \
    npm ci --ignore-scripts --no-audit --no-fund

COPY . .

RUN VITE_API_BASE_URL=/api/v1 npm run build

# ==============================
# Stage 2: Nginx runtime
# ==============================
FROM ${NGINX_BASE} AS runtime

USER root

RUN apk upgrade --no-cache

COPY nginx.conf /etc/nginx/conf.d/default.conf

COPY --from=build /app/dist/ /usr/share/nginx/html/

USER 101:101

EXPOSE 8080

ENTRYPOINT []

CMD ["nginx", "-g", "daemon off;"]