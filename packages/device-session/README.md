# Device session

The HTTP transport validates the message and keeps the enrollment ID for its socket. The session decides whether to enroll or synchronize, checks the active sampling revision and returns the reply. The Controller supplies the clock and connects enrollment and profile actions. Only the transport publishes a live command channel.

Build with `pnpm --filter @hitchlet/device-session... build`. Run the session tests with `pnpm --filter @hitchlet/device-session test`. The Backend device-channel suite covers connection replacement and authorization.
