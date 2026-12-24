# device-agent docker package

`internal/docker` owns Docker Engine inventory and local API relay, Linux
Ubuntu Docker package installation/uninstallation/conflict inspection, Docker
Desktop installation and checked retirement, and Docker disk facts extracted
from the device agent `main` package.

## Entry points

- `ObserveEngines(ctx)` probes local Docker sockets/pipes for host inventory,
  applying the existing 4 second observation timeout, identity/version limits,
  deduplication, and sorted ordering.
- `ChannelHandlers(serviceContext, client, directory)` returns the channel
  handlers for the current connection: `docker.open` on all platforms, plus
  the platform-specific installation, retirement, and disk handlers.
- `RetireManaged(ctx, directory)` removes the locally managed Docker package or
  Desktop installation during device retirement, sharing the same ownership
  and removal decisions as checked retirement.

## Entry dependencies

- `internal/devicechannel` for command handling, response frames, and local
  Docker relay streams.
- `internal/host` for `DockerEngine` inventory facts.
- `internal/service` for installed-file writes, removals, and command output.
- The package does not import `package main` or any other `internal/*` package.
- Platform behavior is split by file-name build constraints:
  `docker_commands_linux.go`, `docker_install_linux.go`,
  `docker_install_conflicts_linux.go`, `docker_uninstall_linux.go`,
  `docker_disk_linux.go`, `docker_inventory_unix.go` (`linux || darwin`),
  `docker_inventory_windows.go`, `docker_inventory_darwin.go`,
  `docker_desktop.go` (`darwin || windows`), `docker_desktop_darwin.go`, and
  `docker_desktop_windows.go`.
- Linux and macOS/Windows have separate `RetireManaged` implementations for
  their respective managed package/Desktop layouts, selected by build tags.

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/docker
GOOS=linux GOARCH=arm64 go build ./internal/docker
GOOS=linux GOARCH=amd64 go build ./internal/docker
GOOS=windows GOARCH=amd64 go build ./internal/docker
GOOS=windows GOARCH=arm64 go build ./internal/docker
GOOS=darwin GOARCH=arm64 go build ./internal/docker
gofmt -l internal/docker
```
