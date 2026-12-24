# device-agent devicetools package

`internal/devicetools` owns tool-pack image installation, removal, digest
verification, extraction, and platform mounting extracted from the device
agent `main` package.

## Entry points

- `Install(out, arguments)` validates the tool-pack name/digest arguments,
  checks install privilege and device registration, downloads and verifies the
  published image digest, mounts and copies the tool volume into the state
  directory, and prints the installed path. The existing 15 minute install
  timeout and 25 second unmount timeout are preserved.
- `Remove(arguments)` validates the arguments and install privilege, then
  removes the installed tool-pack directory.

## Entry dependencies

- `internal/service` for state directory/config/privilege checks, installed-file
  writes, and platform command output.
- The package does not import `package main` or any other `internal/*` package.
- Platform behavior is split by file-name build constraints:
  `device_tools_darwin.go`, `device_tools_linux.go`, and
  `device_tools_windows.go`, which supply the image suffix and mount/unmount
  commands for `.dmg`, `.ext4`, and `.vhdx` tool images.

## Local verification

Run from `apps/device-agent` (using the workspace Go binary/environment):

```sh
go test ./internal/devicetools
GOOS=linux GOARCH=arm64 go build ./internal/devicetools
GOOS=linux GOARCH=amd64 go build ./internal/devicetools
GOOS=windows GOARCH=amd64 go build ./internal/devicetools
GOOS=windows GOARCH=arm64 go build ./internal/devicetools
GOOS=darwin GOARCH=arm64 go build ./internal/devicetools
gofmt -l internal/devicetools
```
