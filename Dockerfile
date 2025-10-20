##########
# Multi-stage Dockerfile for Azure DevOps MCP server
# - Builder compiles TypeScript to JavaScript
# - Runtime runs as non-root (compatible with OpenShift random UID)
# - Distroless rootless base for minimal attack surface
##########

# ---------- Builder ----------
FROM node:20-bookworm-slim AS builder

WORKDIR /app

# Install build deps first for better caching
COPY package*.json ./
RUN npm ci --ignore-scripts

# Copy sources and build
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev

# ---------- Runtime ----------
# Use distroless Node 20 rootless image
FROM gcr.io/distroless/nodejs20-debian12:nonroot AS runtime

WORKDIR /app

# Copy runtime files
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./package.json

# Environment
ENV NODE_ENV=production \
    PORT=3000

# OpenShift runs with a random high UID. Distroless nonroot already uses a non-root user,
# and files are world-readable, so no chown needed.

# Expose HTTP port for /mcp and /sse endpoints
EXPOSE 3000

# Use ENTRYPOINT so Kubernetes can supply args (first arg must be <organization>)
ENTRYPOINT ["/nodejs/bin/node","dist/index.js"]
# Default args can be overridden by K8s/Openshift 'args'
CMD ["--transport","streamable-http","--bind","0.0.0.0"]


