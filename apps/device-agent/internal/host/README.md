# internal/host

Platform discovery for the Hitchlet device agent. The package is standalone:
it imports only the Go standard library, `golang.org/x/sys`, and
`github.com/shirou/gopsutil/v4` (on `darwin` and `windows` profile sampling).
It must not import `package main` or any other `internal/*` package.

## Entry points

- `ObserveHost` / `InteractivePresence`: boot ID and interactive-session presence.
  The boot ID is validated locally with `^[a-f0-9-]{36}$`; `ObserveHost` applies
  a 3 second timeout.
- `CollectDeviceInventory`: base host facts, native OS inventory, sorted
  non-loopback addresses (capped at 64), engine inventory, and power inventory.
  Native inventory fails if memory is zero or the OS version is empty. The
  `darwin` runtime OS is reported as `macos`.
- `ObserveEngineInventory`: builds `EngineInventory` from explicit dependencies.
  `Backends` always starts as `[]string{}` and receives `docker` when Docker
  engines are returned, followed by the VM engine name when non-empty.
- `ObserveEngineChanges`: refreshes engine inventory every 30 seconds. Windows
  reports Docker independently and observes Hyper-V after registration. The
  native role query can finish within the connection lifetime. A failed query
  leaves the last confirmed role intact.
- `DeviceInventory.MarkControlPath`: marks the connected subnet, sorts it first,
  and keeps at most 16 rows in the registration frame.
- `SampleDeviceProfile` / `ProfileCommand`: reads host profile counters and
  implements `hitchlet profile --once` (JSON output is the metrics object).

## Dependencies

Capabilities that remain in `package main` are injected through
`Dependencies`:

- `DockerEngines` supplies observed Docker engines (`observeDockerEngines`).
- `VMEngine` supplies the VM backend name (`tart` or `hyperv`), an empty name
  for confirmed absence, or an error when the observation is inconclusive.
- `PowerInventory` returns AC recovery mode and WOL interfaces; a nil callback
  leaves `ACRecovery` unknown and `WolInterfaces` nil.

## Local verification

From `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/host
GOOS=linux GOARCH=arm64 go build ./internal/host
GOOS=linux GOARCH=amd64 go build ./internal/host
GOOS=windows GOARCH=arm64 go build ./internal/host
GOOS=windows GOARCH=amd64 go build ./internal/host
GOOS=darwin GOARCH=arm64 go build ./internal/host
```
