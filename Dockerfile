FROM node:24.22.0-bookworm AS build
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/backend/package.json apps/backend/package.json
COPY apps/gui/package.json apps/gui/package.json
COPY packages/access/package.json packages/access/package.json
COPY packages/audit/package.json packages/audit/package.json
COPY packages/capacity/package.json packages/capacity/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/environment-lifecycle/package.json packages/environment-lifecycle/package.json
COPY packages/environments/package.json packages/environments/package.json
COPY packages/execution-contract/package.json packages/execution-contract/package.json
COPY packages/execution-engine/package.json packages/execution-engine/package.json
COPY packages/identity/package.json packages/identity/package.json
COPY packages/images/package.json packages/images/package.json
COPY packages/inventory/package.json packages/inventory/package.json
COPY packages/maintenance/package.json packages/maintenance/package.json
COPY packages/provider-hyperv/package.json packages/provider-hyperv/package.json
COPY packages/provider-portainer/package.json packages/provider-portainer/package.json
COPY packages/provider-ssh/package.json packages/provider-ssh/package.json
COPY packages/provider-tart/package.json packages/provider-tart/package.json
COPY packages/resources/package.json packages/resources/package.json
COPY packages/runtime-client/package.json packages/runtime-client/package.json
COPY packages/scheduling/package.json packages/scheduling/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/sqlite/package.json packages/sqlite/package.json
COPY packages/ticket-admission/package.json packages/ticket-admission/package.json
COPY packages/ticket-lifecycle/package.json packages/ticket-lifecycle/package.json
COPY packages/ticket-policy/package.json packages/ticket-policy/package.json
COPY packages/tooling/package.json packages/tooling/package.json
COPY vendor/foundation/ vendor/foundation/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @hitchlet/backend... --filter @hitchlet/gui... build
RUN pnpm deploy --legacy --filter @hitchlet/backend --prod /out/backend

FROM node:24.22.0-bookworm-slim AS runtime
ARG HITCHLET_BUILD_REVISION=unknown
LABEL org.opencontainers.image.revision=${HITCHLET_BUILD_REVISION}
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/var/lib/hitchlet GUI_DIR=/app/gui
WORKDIR /app
COPY --from=build /out/backend ./
COPY --from=build /workspace/apps/gui/dist ./gui
RUN mkdir -p /var/lib/hitchlet && chown node:node /var/lib/hitchlet
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
