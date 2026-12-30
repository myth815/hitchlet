FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS device-build
WORKDIR /src
COPY apps/device-agent/go.mod apps/device-agent/go.sum ./
RUN go mod download
COPY apps/device-agent/ ./
RUN --mount=type=cache,target=/root/.cache/go-build set -eu; mkdir /out; \
    for target in linux macos windows; do \
      for arch in amd64 arm64; do \
        os="$target"; ext=""; \
        if [ "$target" = macos ]; then os=darwin; fi; \
        if [ "$target" = windows ]; then ext=".exe"; fi; \
        CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -buildvcs=false -ldflags="-s -w" -o "/out/hitchlet-$target-$arch$ext" .; \
      done; \
    done

FROM scratch AS device-artifacts
COPY --from=device-build /out/ /
ADD --chmod=0444 --checksum=sha256:6be9b24d7675e053209e4c7a388f01524d95c8eb083523b45ee40523d91a463a https://github.com/PowerShell/PowerShell/releases/download/v7.6.11/PowerShell-7.6.11-win-x64.zip /hitchlet-windows-amd64.exe.pwsh.zip
ADD --chmod=0444 --checksum=sha256:ae726960c8259f5423cae95a2043c45550320077f4f24df5d75affc5f4d1e268 https://github.com/PowerShell/PowerShell/releases/download/v7.6.11/PowerShell-7.6.11-win-arm64.zip /hitchlet-windows-arm64.exe.pwsh.zip

FROM node:24.22.0-bookworm AS build
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/backend/package.json apps/backend/package.json
COPY apps/gui/package.json apps/gui/package.json
COPY apps/runtime-agent/package.json apps/runtime-agent/package.json
COPY packages/access/package.json packages/access/package.json
COPY packages/audit/package.json packages/audit/package.json
COPY packages/capacity/package.json packages/capacity/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/device-remote/package.json packages/device-remote/package.json
COPY packages/device-session/package.json packages/device-session/package.json
COPY packages/environment-lifecycle/package.json packages/environment-lifecycle/package.json
COPY packages/environments/package.json packages/environments/package.json
COPY packages/execution-contract/package.json packages/execution-contract/package.json
COPY packages/execution-engine/package.json packages/execution-engine/package.json
COPY packages/identity/package.json packages/identity/package.json
COPY packages/images/package.json packages/images/package.json
COPY packages/inventory/package.json packages/inventory/package.json
COPY packages/lease-remote/package.json packages/lease-remote/package.json
COPY packages/leases/package.json packages/leases/package.json
COPY packages/maintenance/package.json packages/maintenance/package.json
COPY packages/oci-client/package.json packages/oci-client/package.json
COPY packages/power-control/package.json packages/power-control/package.json
COPY packages/provider-hyperv/package.json packages/provider-hyperv/package.json
COPY packages/provider-docker/package.json packages/provider-docker/package.json
COPY packages/provider-ssh/package.json packages/provider-ssh/package.json
COPY packages/provider-tart/package.json packages/provider-tart/package.json
COPY packages/resources/package.json packages/resources/package.json
COPY packages/runtime-client/package.json packages/runtime-client/package.json
COPY packages/scheduling/package.json packages/scheduling/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/sqlite/package.json packages/sqlite/package.json
COPY packages/ticket-admission/package.json packages/ticket-admission/package.json
COPY packages/tickets/package.json packages/tickets/package.json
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
COPY --from=device-artifacts / ./device
COPY --from=build /workspace/apps/gui/dist ./gui
RUN mkdir -p /var/lib/hitchlet && chown node:node /var/lib/hitchlet
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
