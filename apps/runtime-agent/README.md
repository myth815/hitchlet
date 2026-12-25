# Linux Runtime Agent: Docker network and fixed storage facts

The `dist/main.js` entry point implements the D10b network boundary. Go device services publish host inventory and presence independently of the Runtime network deployment. The Hitchlet Controller creates and removes networks and containers through native Docker SSH. The Agent accepts four schema-checked actions (`network.ensure`, `inspect`, `revoke`, `remove`) and invokes fixed Docker/iptables argument vectors; there is no shell, command string, or caller-supplied interface in the protocol. The config schema, daemon startup, TLS client-certificate checks, and local Engine binding are defined in [`main.ts`](src/main.ts), [`server.ts`](src/server.ts), [`engine.ts`](src/engine.ts), and [`worker.ts`](src/worker.ts); treat those files as the field and behavior authority.

For explicit filtered network actions, the supported Engine must report the Docker 29 `FirewallBackend.Driver=iptables`, expose `DOCKER-USER`, and run on the Linux host where the Agent can inspect the local daemon and its firewall rules. nftables-only Engines, remote TCP Engine endpoints, IPv6 allocation networks, dynamic host ports, and published IPv6 listeners fail closed. The host must already have `br_netfilter` loaded. If it is absent, stop deployment and have a host administrator handle module loading and persistence under that host's normal change policy; the Agent never loads modules, receives `SYS_MODULE`, or changes the global `net.bridge.bridge-nf-call-iptables` sysctl. It checks the module and each owned bridge's `nf_call_iptables` state; `ensure` and `revoke` enable/read back only that owned bridge's flag, while `inspect` only verifies it. If `br_netfilter`, the per-bridge flag, or its readback cannot be proven, that allocation is rejected. See [`engine.ts`](src/engine.ts) for the exact checks.

Startup reads the configured local Engine's Docker info once and checks Engine identity first. Storage and ordinary Docker bridge delivery do not require a particular firewall backend; the iptables backend check belongs to explicit filtered network inspection/removal, alongside its existing policy actions. `SecurityOptions` is used only for a fixed `rootless`, `rootful`, or `unknown` diagnostic; missing or malformed metadata reports `unknown` and does not determine eligibility. The Agent rejects an Engine only when the Engine identity, required Docker firewall/backend details, `DOCKER-USER` chain, bridge/sysctl state, actual firewall rules, storage constraints, or required permissions cannot be verified or satisfied. This does not establish Docker rootless support: the same checks and per-Engine isolation and storage qualification still apply, and Windows/WSL setups have not obtained Hitchlet qualification.
A bounded Windows/WSL smoke-test evidence note records the verified scope and remaining gaps in [WINDOWS-WSL-PREFLIGHT-2026-11-02.md](../../docs/WINDOWS-WSL-PREFLIGHT-2026-11-02.md).

For each fully inspected allocation, `ensure` and `revoke` also disable and read back IPv6 only on that owned bridge; `inspect` only verifies the setting. Tenant containers must be created with both `net.ipv6.conf.all.disable_ipv6=1` and `net.ipv6.conf.default.disable_ipv6=1` in Docker HostConfig. No host-wide IPv6 setting or unrelated interface is changed. Docker network and container identity, bridge name/gateway, userland-proxy mode, and fixed published-port bindings are read from the local Engine before rules are installed. Userland-proxy traffic is covered by a host `INPUT` rule for the exact IPv4 binding; DNAT/routed traffic uses `DOCKER-USER`/`FORWARD`. Rules deny tenant-to-host access, same-bridge peer traffic, undeclared ingress and undeclared egress; explicit source/port ingress and destination/protocol/port egress are allowed. Management denies precede established-flow permits, and matching existing flows are removed before a policy update is acknowledged. The fixed firewall compiler and readback logic are in [`firewall.ts`](src/firewall.ts).

## Build and start

On the Linux Engine host, check `test -d /sys/module/br_netfilter` before
admitting the Node, including after a host or Docker-base VM reboot. Docker
daemon readiness alone does not prove this prerequisite. For an administrator
managed Ubuntu/systemd host, module loading and boot persistence can be prepared
explicitly:

```sh
sudo modprobe br_netfilter
printf 'br_netfilter\n' | sudo tee /etc/modules-load.d/hitchlet.conf >/dev/null
test -d /sys/module/br_netfilter
```

Run these on the actual Engine host under its change policy, then verify again
after reboot. The Runtime Agent keeps only `NET_ADMIN`; it never loads modules.
If the module is missing, keep admission paused, restore the prerequisite and
let existing cleanup recover before admitting new work. Never release a Claim
or delete its journal to bypass this failure.

The full filtered-network deployment requires Node 24, the official Docker CLI 29, iptables commands, `conntrack-tools`, `iproute2`, the local Docker Unix socket, the host network namespace, and access to the Engine's `DOCKER-USER` chain. The [Dockerfile](Dockerfile) defines the image contents and pinned CLI default. Build only against an explicitly selected, isolated Linux Docker context; never rely on the caller's default context:

```sh
: "${HITCHLET_DOCKER_CONTEXT:?set a dedicated non-default Linux Docker context}"
docker --context "$HITCHLET_DOCKER_CONTEXT" build \
  -f apps/runtime-agent/Dockerfile -t hitchlet-runtime-agent:0.1.0 .
```

The Runtime Agent image runs as root inside its container because it must manage host firewall rules and write the narrow bridge IPv6 sysctl mount. It drops all Linux capabilities and adds only `NET_ADMIN`; it uses a read-only root filesystem and a separately persisted journal directory. The local Docker socket remains a full privileged control-plane channel even when mounted read-only at the filesystem level. Restrict it to this trusted management Agent; never expose the socket, host network, or Agent capabilities to tenant containers. Rootless/user-namespace mode alone does not determine eligibility. Any Engine mode must pass the same exact local inspection and required socket/sysctl/firewall checks; a missing capability or permission fails closed. This repository has not qualified Windows or WSL Engine setups.

```sh
node --version # must report v24.x
corepack pnpm --version # must report pnpm 10 or newer
```

The deployable image contains Node 24, official Docker CLI 29, iptables, `conntrack-tools`, and `iproute2`. Run it in the Linux Docker host's network namespace so Engine identity and bridge inspection refer to the same local daemon. The Agent reads userland-proxy mode from Docker 29's `FirewallBackend.Info.EnableUserlandProxy`, not from a guessed daemon default or an unmounted host config file. Do not bind-mount another `/proc` or `/sys` over container views. Mount only the host's `/proc/sys/net/ipv6/conf` at a dedicated writable target; this lets the Agent change IPv6 state on a fully verified allocation bridge while leaving unrelated interfaces untouched. If the host prevents writes, the operation fails before firewall changes.

Prepare a strict JSON config file using the fields and validation in [`main.ts`](src/main.ts): `host`, `port`, `installationId`, `runtimeIdentityId`, `nativeEngineId`, `agentId`, `dockerHost`, `ipv6SysctlRoot`, `journalFile`, `tokenFile`, `caFile`, `certFile`, and `keyFile`. The installation/runtime/agent IDs must match the controller's paired Agent; the configured native Engine ID must match the local Engine read through the Unix socket. For a Linux service set `dockerHost` to `unix:///var/run/docker.sock` and `ipv6SysctlRoot` to `/proc/sys/net/ipv6/conf`. The listener requires a trusted client certificate and an additional bearer token; see [`server.ts`](src/server.ts). Keep token and private key files root-readable only (mode `0600`), and pass only a non-secret config path through the service environment. Credentials are not accepted through argv, logged, or written to the journal.

Start it under a service manager with:

```sh
HITCHLET_RUNTIME_AGENT_CONFIG=/etc/hitchlet/runtime-agent.json node /opt/hitchlet/runtime-agent/dist/main.js
```

For an isolated Linux Engine host, an explicit-context container launch is:

```sh
: "${HITCHLET_DOCKER_CONTEXT:?set a dedicated non-default Linux Docker context}"
docker --context "$HITCHLET_DOCKER_CONTEXT" build \
  -f apps/runtime-agent/Dockerfile -t hitchlet-runtime-agent:0.1.0 .
docker --context "$HITCHLET_DOCKER_CONTEXT" run --detach --name hitchlet-runtime-agent --restart unless-stopped \
  --network host --pid=host --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  --cap-drop ALL --cap-add NET_ADMIN --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly \
  --mount type=bind,source=/proc/sys/net/ipv6/conf,target=/run/host-ipv6-conf,rw \
  --mount type=bind,source=/etc/hitchlet/runtime-agent,target=/run/hitchlet,readonly \
  --mount type=bind,source=/var/lib/hitchlet-runtime-agent,target=/var/lib/hitchlet-runtime-agent \
  hitchlet-runtime-agent:0.1.0
```

Create `/etc/hitchlet/runtime-agent/runtime-agent.json` with `journalFile` set to `/var/lib/hitchlet-runtime-agent/journal.json`, `dockerHost` set to `unix:///var/run/docker.sock`, `ipv6SysctlRoot` set to `/run/host-ipv6-conf`, and credential paths under `/run/hitchlet`. Set `host` and `port` to the controller-facing management interface and port; make the journal directory writable only to the Agent's container identity. Run these commands on the Linux Engine host, not on a workstation whose context merely points elsewhere. The Agent itself does not use Docker contexts: it passes the configured local Unix socket to Docker CLI and verifies the configured native Engine ID before every action.

The journal file is atomically replaced and fsynced after durable state changes. A corrupt journal or unsupported Engine prevents startup/action. The Controller creates and inspects the dedicated bridge and stopped containers through native Docker SSH, including stable allocation labels and fully allocated IPv4 host port bindings, before `ensure`; the Agent verifies them against the local Engine before installing rules. Start containers only after an `installed` result whose `rulesetHash` matches the plan. During cleanup, the Controller sends `revoke`, stops and deletes the containers and deletes the bridge through native Docker SSH, then sends `remove`; the Agent checks its authenticated Engine for absence itself.

The controller side exports `buildRuntimeNetworkPlan`, `buildRuntimeNetworkCommand`, `hashRuntimeNetworkRules`, `readRuntimeNetworkCredentialFiles`, and `RuntimeNetworkHttpClient` from `apps/backend/src/execution/adapters/runtime/runtime-network-client.ts`. Application code should provide `loadCredentials()` backed by its versioned secret store; the file loader is only for explicit service deployments. Use a new `commandId` for a new command and retain the original command object for same-command retries. `expectedRulesetHash` is SHA-256 over the shared compiler's exact managed iptables argv material; `contentHash` is SHA-256 over the complete command with only its own field omitted.

## Explicit-context preflight for filtered-network evidence

This optional filtered-network evidence helper is not an ordinary bridge lease prerequisite. It reads Docker 29 `FirewallBackend.Driver`, matching the Runtime parser. This read-only helper refuses the default Docker context and requires the expected native Engine ID on every run. It never changes Docker context or creates, starts, stops, or deletes resources:

```sh
export HITCHLET_DOCKER_CONTEXT='your-isolated-linux-context'
export HITCHLET_EXPECTED_ENGINE_ID='the-Engine-ID-you-independently-verified'
export HITCHLET_NETWORK_ID='the-dedicated-allocation-network-ID'
export HITCHLET_ALLOCATION_ID='the-allocation-ID'
./apps/runtime-agent/scripts/preflight-context.sh
```

Run that on the operator workstation before any manual lab command. All Docker commands, including build and run, must keep the explicit `docker --context "$HITCHLET_DOCKER_CONTEXT"` prefix. Do not use `docker context use`, the default context, or a command that omits the selected context. Replace the example context name and IDs with values from the isolated host; no lab-specific identity is part of this repository.

For a real published TCP port probe, configure an SSH-accessible allowed LAN client and a denied LAN client, then run `scripts/probe-published-port.sh` with `HITCHLET_ALLOWED_PROBE_HOST`, `HITCHLET_DENIED_PROBE_HOST`, `HITCHLET_PUBLISHED_HOST`, and `HITCHLET_PUBLISHED_PORT` set. The script reruns the explicit-context/Engine/network preflight and makes no Docker changes. Confirm the clients egress from the intended allowlisted and unlisted source addresses; hostnames alone do not prove source identity.

## Real-network evidence for explicit filtered delivery

Unit tests exercise the rule compiler, persistent command replay, epoch/control-version fencing, ensure/revoke serialization, durable revoke tombstones, local-Engine rejection, and absence-gated remove. They do not prove packet isolation or constitute M1 acceptance. For the isolated target Engine, capture a before/after `iptables-save` snapshot and real probes for all of the following before recording its filtered network capability as verified (ordinary bridge entrypoint delivery uses its own relevant resource/bridge checks):

- An allowed source reaches the declared published TCP/UDP entry; an unlisted source cannot reach it.
- INPUT blocks tenant-to-host services, while FORWARD blocks an unlisted external destination and allows an explicitly granted NAS data protocol/port.
- A NAS management port on the same address is denied while its granted data port remains reachable.
- Adding a management deny terminates an already established matching flow as well as preventing new flows.
- The container cannot reach another container on the bridge, regardless of source allowlists.
- The bridge has IPv6 disabled in Docker network inspection and the live interface sysctl; probes over IPv6 fail.
- Docker and Agent restarts preserve the rules before workloads are allowed to start. Repeat the allow/deny and NAS probes after restart.

The real probes must originate from the actual allowed and denied LAN paths. A loopback-only probe, mocked Engine, successful API response, or preflight alone is not evidence of isolation. Keep the target context isolated from unrelated workloads; the Agent never flushes global firewall state and only manages its allocation-owned rules and jumps.


## D23 fixed storage and real image capacity

`POST /v1/storage-facts` uses the same mTLS and bearer boundary as network actions.
It returns fixed source evidence, actual DockerRootDir filesystem capacity, and
(optionally for takeover) installation-owned container/network/volume labels.
It has no mount/unmount/shell action and never creates a missing source directory.
Administrators pre-mount local/NFS/SMB roots on the **same Linux daemon host**.
Unsupported protocols, missing capabilities or absent mounts fail closed; simulator
facts do not attest real Docker storage.

Add `storageRoots` to the protected Agent config, e.g.:

```json
[
  {"sourceRef":"/srv/hitchlet/approved/local","protocol":"local","secretVersionRef":null,"mountPoint":"/srv/hitchlet/approved","mountSource":"/dev/actual-host-device"},
  {"sourceRef":"/srv/hitchlet/approved/nas","protocol":"nfs","secretVersionRef":"secret:00000000000000000000000000000000","mountPoint":"/srv/hitchlet/approved/nas","mountSource":"nas.example:/export/hitchlet"}
]
```

These are examples: obtain exact mount source/mountpoint from the deployed Agent
view; never guess the device. `sourceRef`, protocol and secret revision must
exactly match the immutable authorized storage profile. SMB uses protocol `smb`,
actual filesystem `cifs` and exact `//server/share` mount source. NAS authentication
is performed by the host's pre-mounted filesystem; Hitchlet does not interpolate
credentials into mount options. Its separate secret reference identifies that
approved mount credential version and must still be available before prepare.
Local profiles normally use null. Secret rotation requires explicit new mount/
profile/Agent static approval; it does not retarget frozen grants.

For TurboCli workspaces on separate ext4 images, set `localSubmountPrefix` on
the local root to the relative mount parent, for example `mounts`. Keep
`mountPoint` and `mountSource` anchored to the parent filesystem. Set
`TURBOCLI_WORKSPACE_MOUNT_FACTS_DIRECTORY` to the same absolute root-owned
`0700` directory on TurboCli maintenance and Runtime. Maintenance publishes
the verified loop device and backing image on borrow and withdraws the record
on return. Runtime checks that record against the live mount before preparing
the requested project and home paths. For a containerized Runtime, bind the
facts directory at the same path read-only.

The Agent container requires `--pid=host` to compare `/proc/1/mountinfo` with
`/proc/self/mountinfo`, a same-absolute-path readonly `rslave` bind of the approved
parent, and a same-path readonly bind of the daemon's actual DockerRootDir. For
example add (only after preparing those host paths):

```sh
--mount type=bind,source=/srv/hitchlet/approved,target=/srv/hitchlet/approved,readonly,bind-propagation=rslave
--mount type=bind,source=/var/lib/docker,target=/var/lib/docker,readonly
```

Use the actual DockerRootDir, which may differ from `/var/lib/docker`. The host
parent must propagate unmount events; verify propagation during deployment. An
Agent overlay directory or wrong local bind cannot prove host source/capacity:
checks compare filesystem type/source, major:minor and mount-root-relative mapping
against host PID1. A legitimate host bind root such as `/docker` is allowed;
mount-root need not equal mountpoint. Self namespace IDs are excluded from frozen
evidence, so replacing the Agent container preserves evidence when the host mount
and source inode are unchanged. Actual host remount/source replacement invalidates
it and requires explicit reconciliation.

Approved root and every ancestor of a selected source must prevent the shipped
workspace uid1000 from renaming components. No symlinks are accepted; tenant-owner
write, group-write (including ACL masks) and world-write ancestors are rejected,
except root/admin-owned sticky parents protecting a non-tenant-owned next entry.
The selected source itself may be writable for an independent output grant.
Administrator changes remain trusted; these checks do not claim to eliminate all
TOCTOU races against a privileged host administrator. NFS/SMB server permissions
must honor this identity and prevent tenant parent replacement. Verify read-only
writes fail and a separate authorized output works with the actual deployed UID.

Persistent bind targets may nest under `/workspace/persistent`; `/workspace`
itself remains the per-allocation owned volume. Grants cannot overlap each other
or reserved control targets. Docker binds disable recursive submount inclusion
and use rprivate propagation; readback checks exact source/target/RW. Persistent
references are always manifest `reference`/`keep`, never destroy objects. Cleanup
removes the container before its temporary volume and never recursively visits
NAS paths. Missing/unmounted/replaced roots prevent preparation/readiness, while
cleanup and persistent source preservation remain possible.

To rotate Runtime control: prepare a new independent bearer secret, stop the
Agent, replace token/config atomically and restart with the same journal/Engine
identity; update the controller Node Runtime credential configuration. Old bearer
HTTP401/403 and new authenticated facts prove takeover; an epoch number or timeout
alone does not. Do not grant SYS_ADMIN for this storage protocol. D23 only reads
mount facts; host mount administration stays outside Hitchlet.

机器观测由 Go 设备服务上报。正常关机和重启通过 Go 设备服务下发，虚拟机可由所属引擎执行原生动作。详见 [Environment 电源操作](../../docs/ENVIRONMENT-POWER.md)。

## 原生 Linux Docker 的只读工具包

在供给 Docker Engine 的 Linux 环境内运行同一个 `dist/main.js`。启用时，Runtime 需要本机 Unix Docker socket 和原生宿主 mount namespace 的 root 权限。租客容器沿用原有权限。新配租客容器会预留自己的 `/opt/hitchlet-tools`，现有工作区和数据挂载继续使用原配置。

使用原生服务时，确保工具目录和启动器对容器内的工作用户可遍历、可执行。Studio 的 systemd Runtime 使用 `UMask=0022`，专用缓存目录仍由 root 保护。若使用 `0077`，工作用户无法访问工具会话的 `control.sock`。只提供版本与架构元数据的镜像应按[工具发布项](../../docs/TOOLS-CLI.md)配置 `commands` 和 `probe`，直接使用 OCI 声明时清单还须包含 `activation`。

在 Runtime 配置中加入 `toolPacks.directory` 和 `toolPacks.packs`，按工具包 ID 登记允许的 SHA-256 摘要。指定专属的 root 所有目录，并在其 `images/` 下放置 `${SHA256_HEX}.ext4`，镜像所有者为 root，文件权限 `0444`。消费方负责镜像内的可执行入口及当前 worker OS、架构和 ABI 所需的依赖。发布前验证镜像干净可只读使用、工具在正常租客账号下可执行。对启用工具包的原生 Docker 节点，登记 `runtimeProfile.toolPacksEnabled: true`。只有冻结配置含此能力的新租约会预留工具根。

控制器通过原有 mTLS 和 Bearer 调用固定 `/v1/tool-pack-actions`。Runtime 对照实际 Engine、分配代次和容器身份，从宿主向专属工具根单向传播，只挂载经过摘要核对的 ext4。成功回执包含该容器命名空间内实际的只读挂载 ID 和设备。归还时先查实原生容器已删除，再撤下该分配的绑定。其他活动绑定继续引用同一缓存，最后一份引用释放后可以卸载缓存，已发布镜像文件留在 `images/`。
