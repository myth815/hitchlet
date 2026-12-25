# device-agent agent package

`internal/agent` owns the device connection identity hello exchange, heartbeat and
profile sampling, reconnect loop, command registration for one connection, and
the device retirement ordering extracted from the device agent `main` package.

## Entry points

- `Runtime` is the main-owned runtime (VM runtime) loaded for a connection; a nil
  runtime means none.
- `Options` carries the main-owned dependencies: `Host` (Docker/VM/power inventory
  callbacks), `RegisterCommands` (registers main-owned power, Docker, and VM
  command handlers for one connection), `StartRuntime` (loads/reloads the runtime
  before a connection and returns a release function), `RetireHostVMEngine`,
  `VMRestartRequired`, and `RetireManagedDocker`.
- `Register` opens one hello connection (no commands) for device installation and
  returns the registered machine ID.
- `Run` owns the reconnect loop and retirement sequence for a running device
  service. On retirement the service replaces its credentials with a local
  cleanup record. A subsequent launch resumes cleanup without reconnecting or
  starting the VM Runtime. Native failures retain the record and loader, and
  a required reboot keeps the record until the next launch.
  On Windows, start the stopped service again after correcting the native
  failure. If service removal already succeeded, run `hitchlet agent` as
  administrator from the same release's installer binary to resume cleanup
  in the default state directory before reinstalling.

## Entry dependencies

- `internal/service` for the installed device config (`Config`, `ReadConfig`,
  `ControllerURL`, `StateDirectory`, `RemoveFile`, `RemoveService`).
- `internal/host` for host state, device/engine inventory, engine change
  observation, and device profile sampling.
- `internal/desktop` for desktop command handlers, retirement, managed desktop
  account removal, and cleanup-pending handling.
- `internal/devicechannel` for the control connection and command handlers.
- The main package injects power/Docker/VM callbacks through `Options`; this
  package does not import `package main`.
- `Register` receives its `host.Dependencies` directly so installation can send
  the hello inventory without constructing a runtime.

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/agent
GOOS=linux GOARCH=arm64 go build ./internal/agent
GOOS=linux GOARCH=amd64 go build ./internal/agent
GOOS=windows GOARCH=amd64 go build ./internal/agent
GOOS=windows GOARCH=arm64 go build ./internal/agent
GOOS=darwin GOARCH=arm64 go build ./internal/agent
gofmt -l internal/agent
```

The main package may be temporarily uncompilable while its callers are adapted
to the exported API.
