import { createHash } from "node:crypto";
import ssh2, { type Client, type ClientChannel } from "ssh2";
import type {
  HostCleanupTarget,
  HostManagedAccount,
} from "@hitchlet/contracts/admin";
import { renderManagedHostCleanup } from "./enrollment-scripts.js";
const { Client: SshClient, utils } = ssh2;
const WINDOWS_POWERSHELL_STDIN =
  'powershell.exe -NoLogo -NoProfile -NonInteractive -Command "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))"';

interface SshTarget {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly fingerprint: string;
}

interface CommandResult {
  readonly code: number | null;
  readonly output: string;
}

interface EnrollmentTarget {
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
  readonly username?: string;
  readonly account?: HostManagedAccount | undefined;
}

/** Authenticates with the dedicated enrollment key against a verified host identity. */
export class HostEnrollmentSshConnection {
  private readonly sessions = new Map<string, Set<Client>>();

  public closeManagementSessions(privateKey: string): void {
    const id = createHash("sha256").update(privateKey).digest("hex");
    for (const client of this.sessions.get(id) ?? []) client.destroy();
  }

  public generateKeyPair(): { publicKey: string; privateKey: string } {
    const generated = utils.generateKeyPairSync("ed25519");
    return {
      publicKey: generated.public.trim().split(/\s+/).slice(0, 2).join(" "),
      privateKey: generated.private,
    };
  }

  /**
   * Executes a fixed Provider program using the enrolled account and pinned destination.
   * @param input - Enrollment attachment from Inventory.
   * @param privateKey - Dedicated Controller identity for this target.
   * @param program - Internal Provider shell program, supplied on standard input.
   * @returns Bounded standard output and the authentication process exit code.
   */
  public async managedLinuxCommand(
    input: EnrollmentTarget,
    privateKey: string,
    program: string,
    signal?: AbortSignal,
  ): Promise<CommandResult> {
    return this.withEnrollment(
      input,
      privateKey,
      (client: Client) =>
        command(client, "sudo -n /bin/sh -s", program, 240_000),
      signal,
    );
  }

  /** Runs a fixed elevated Windows provider program using the pinned enrollment. */
  public async managedWindowsCommand(
    input: EnrollmentTarget,
    privateKey: string,
    program: string,
  ): Promise<CommandResult> {
    return this.withEnrollment(input, privateKey, (client) =>
      command(client, WINDOWS_POWERSHELL_STDIN, program),
    );
  }

  /** Begins the same ownership-checked cleanup used by the offline script. */
  public async cleanRetiredHost(
    input: EnrollmentTarget,
    privateKey: string,
    origin: string,
    controllerId: string,
    target: HostCleanupTarget,
    signal: AbortSignal,
  ): Promise<boolean> {
    const platform = target.account?.platform;
    if (!platform || target.publicKeys.length === 0) return false;
    const program = renderManagedHostCleanup(
      platform,
      origin,
      controllerId,
      target,
    );
    const shell =
      platform === "windows" ? WINDOWS_POWERSHELL_STDIN : "sudo -n /bin/sh -s";
    const result = await this.withEnrollment(
      input,
      privateKey,
      (client) => command(client, shell, program, 4_000),
      signal,
    );
    return result.code === 0;
  }

  /**
   * Opens a binary channel using the same enrollment identity and host pin as installation.
   * @param input - Recorded enrollment attachment.
   * @param privateKey - Dedicated management key for this enrollment.
   * @param program - Fixed executable command supplied by a trusted provider.
   * @param consume - Runs the protocol and waits until the channel can be released.
   * @param signal - Deadline for opening and using the SSH session.
   * @returns The result of consuming the channel.
   */
  public async managedLinuxStream<T>(
    input: EnrollmentTarget,
    privateKey: string,
    program: string,
    consume: (channel: ClientChannel) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return this.withEnrollment(
      input,
      privateKey,
      async (client: Client) => {
        const channel: ClientChannel = await new Promise<ClientChannel>(
          (resolve, reject) => {
            client.once("close", () =>
              reject(
                new Error("SSH connection closed before opening its channel"),
              ),
            );
            client.exec(program, { pty: false }, (error, stream) => {
              if (error) reject(error);
              else resolve(stream);
            });
          },
        );
        channel.stderr.resume();
        try {
          return await consume(channel);
        } finally {
          channel.destroy();
        }
      },
      signal,
    );
  }

  /**
   * Proves a pinned host's SSH authentication result without running a command.
   * @param input - Recorded destination and host identity.
   * @param privateKey - Credential to verify.
   * @returns Whether the pinned host accepted the key.
   * @throws {Error} A connection, key or protocol error prevented proof.
   */
  public async acceptsManagementKey(
    input: EnrollmentTarget,
    privateKey: string,
  ): Promise<boolean> {
    try {
      return await this.withEnrollment(
        input,
        privateKey,
        async (): Promise<boolean> => true,
      );
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        "level" in error &&
        error.level === "client-authentication" &&
        error.message === "All configured authentication methods failed"
      ) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Authenticates to a published enrollment and scopes one use of the connection.
   * @param input - Recorded host and pinned public key.
   * @param privateKey - Matching Controller identity.
   * @param use - Work performed on the authenticated session.
   * @param signal - Deadline for opening and using a streaming Provider session.
   * @returns The result of the work.
   */
  private async withEnrollment<T>(
    input: EnrollmentTarget,
    privateKey: string,
    use: (client: Client) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const parsed = utils.parseKey(input.hostKey);
    if (
      parsed instanceof Error ||
      parsed.isPrivateKey() ||
      parsed.type !== "ssh-ed25519"
    ) {
      throw new Error("Invalid SSH host identity");
    }
    return this.connect(
      {
        host: input.host,
        port: input.port,
        username: input.account?.username ?? input.username ?? "hitchlet",
        fingerprint: fingerprint(parsed.getPublicSSH()),
      },
      privateKey,
      use,
      signal,
    );
  }

  /** Verifies the enrolled account can administer the host and returns a fresh inventory. */
  public async collect(input: EnrollmentTarget, privateKey: string) {
    const parsed = utils.parseKey(input.hostKey);
    if (
      parsed instanceof Error ||
      parsed.isPrivateKey() ||
      parsed.type !== "ssh-ed25519"
    )
      throw new Error("Invalid SSH host identity");
    return this.connect(
      {
        host: input.host,
        port: input.port,
        username: input.account?.username ?? input.username ?? "hitchlet",
        fingerprint: fingerprint(parsed.getPublicSSH()),
      },
      privateKey,
      async (client) => {
        const detected = await command(client, "uname -s");
        if (
          detected.code === 0 &&
          ["Linux", "Darwin"].includes(detected.output.trim())
        ) {
          const facts = await command(client, "/bin/sh -s", unixInventory);
          if (facts.code !== 0)
            throw new Error("SSH account cannot read privileged inventory");
          const [
            platform,
            architecture,
            name,
            version,
            cpu,
            threads,
            memory,
            disk,
            networks,
            backends,
          ] = facts.output.trimEnd().split(/\r?\n/);
          if (!name || !version || !cpu)
            throw new Error("Host inventory is incomplete");
          return {
            name,
            os: platform === "Linux" ? ("linux" as const) : ("macos" as const),
            version,
            architecture: arch(architecture),
            cpu,
            logicalCpu: Number(threads),
            memoryMiB: Number(memory),
            diskMiB: Number(disk),
            addresses: networks?.split(" ").filter(Boolean) ?? [],
            backends: (backends?.split(" ").filter(Boolean) ?? []) as Array<
              "docker" | "hyperv" | "tart" | "kvm"
            >,
            collectedAt: new Date().toISOString(),
          };
        }
        const facts = await command(client, powershell(windowsInventory));
        if (facts.code !== 0)
          throw new Error("SSH account cannot read privileged inventory");
        return {
          ...(JSON.parse(facts.output) as {
            name: string;
            os: "windows";
            version: string;
            architecture: "amd64" | "arm64";
            cpu: string;
            logicalCpu: number;
            memoryMiB: number;
            diskMiB: number;
            addresses: string[];
            backends: Array<"docker" | "hyperv">;
          }),
          collectedAt: new Date().toISOString(),
        };
      },
    );
  }

  private async connect<T>(
    target: SshTarget,
    privateKey: string,
    use: (client: Client) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const client: Client = new SshClient();
    const sessionId = createHash("sha256").update(privateKey).digest("hex");
    const clients = this.sessions.get(sessionId) ?? new Set<Client>();
    clients.add(client);
    this.sessions.set(sessionId, clients);
    const abort = (): void => {
      client.destroy();
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        client.on("error", reject);
        client.once("ready", resolve);
        client.once("close", () => reject(new Error("SSH connection closed")));
        client.connect({
          host: target.host,
          port: target.port,
          username: target.username,
          privateKey,
          readyTimeout: 8_000,
          keepaliveInterval: 5_000,
          keepaliveCountMax: 2,
          algorithms: { serverHostKey: ["ssh-ed25519"] },
          hostVerifier: (key: Buffer) =>
            fingerprint(key) === target.fingerprint,
        });
      });
      return await use(client);
    } finally {
      signal?.removeEventListener("abort", abort);
      clients.delete(client);
      if (clients.size === 0) this.sessions.delete(sessionId);
      client.end();
    }
  }
}

function command(
  client: Client,
  program: string,
  input?: string,
  timeoutMs = 15_000,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("SSH command timed out")),
      timeoutMs,
    );
    client.exec(program, { pty: false }, (error, stream) => {
      if (error) {
        clearTimeout(timeout);
        reject(error);
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      stream.on("data", (data: Buffer) => {
        size += data.length;
        if (size > 32_768) {
          clearTimeout(timeout);
          stream.destroy();
          reject(new Error("SSH inventory output exceeded its limit"));
        } else chunks.push(data);
      });
      // Installation diagnostics may include native command output. Discard it instead of returning secrets.
      stream.stderr.resume();
      stream.once("error", (failure: Error) => {
        clearTimeout(timeout);
        reject(failure);
      });
      stream.once("close", (code: number | null) => {
        clearTimeout(timeout);
        resolve({ code, output: Buffer.concat(chunks).toString("utf8") });
      });
      stream.end(input);
    });
  });
}

function fingerprint(value: Buffer): string {
  return (
    "SHA256:" +
    createHash("sha256").update(value).digest("base64").replace(/=+$/, "")
  );
}

function powershell(source: string): string {
  return (
    "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
    Buffer.from(source, "utf16le").toString("base64")
  );
}

function arch(value: string | undefined): "amd64" | "arm64" {
  if (value === "x86_64") return "amd64";
  if (value === "arm64" || value === "aarch64") return "arm64";
  throw new Error("Unsupported architecture");
}

const unixInventory =
  [
    "set -eu",
    'test "$(sudo -n id -u)" = 0',
    "uname -s; uname -m; hostname -s",
    'case "$(uname -s)" in',
    "  Linux)",
    '    . /etc/os-release; printf "%s\\n" "$PRETTY_NAME"',
    '    LC_ALL=C lscpu | awk -F ": *" \'$1=="Model name" && $2!="-" {model=$2} $1=="Vendor ID" {vendor=$2} $1=="Architecture" {arch=$2} END {if (model) print model; else if (vendor) print vendor " " arch; else print arch}\'',
    "    getconf _NPROCESSORS_ONLN",
    "    awk '/^MemTotal:/{printf \"%d\\n\",$2/1024}' /proc/meminfo",
    "    df -Pk / | awk 'NR==2 {printf \"%d\\n\",$2/1024}'",
    "    hostname -I",
    '    for kind in docker kvm; do case "$kind" in docker) if command -v docker >/dev/null 2>&1; then printf "%s " docker; fi ;; kvm) if test -c /dev/kvm; then printf "%s " kvm; fi ;; esac; done; printf "\\n"',
    "    ;;",
    "  Darwin)",
    "    sw_vers -productVersion",
    "    sysctl -n machdep.cpu.brand_string || uname -m",
    "    sysctl -n hw.logicalcpu",
    "    sysctl -n hw.memsize | awk '{printf \"%d\\n\",$1/1048576}'",
    "    df -Pk / | awk 'NR==2 {printf \"%d\\n\",$2/1024}'",
    '    /sbin/ifconfig | awk \'/inet /{printf "%s ",$2} END {printf "\\n"}\'',
    '    if command -v docker >/dev/null 2>&1; then printf "%s " docker; fi; if command -v tart >/dev/null 2>&1; then printf "%s " tart; fi; printf "\\n"',
    "    ;;",
    "esac",
  ].join("\n") + "\n";

const windowsInventory = [
  "$ErrorActionPreference = 'Stop'",
  "$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())",
  "if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 }",
  "$os = Get-CimInstance Win32_OperatingSystem",
  "$system = Get-CimInstance Win32_ComputerSystem",
  "$cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1)",
  '$disk = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID=\'"+$env:SystemDrive+"\'")',
  '$arch = switch ($cpu.Architecture) { 9 {"amd64"} 12 {"arm64"} default { throw "Unsupported architecture" } }',
  '$backends = @(); if (Get-Service vmms -ErrorAction SilentlyContinue) { $backends += "hyperv" }; if (Get-Command docker -ErrorAction SilentlyContinue) { $backends += "docker" }',
  '$ips = @(Get-NetIPAddress | Where-Object {$_.AddressFamily -eq "IPv4" -or $_.AddressFamily -eq "IPv6"} | ForEach-Object {$_.IPAddress})',
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new()",
  '@{name=$env:COMPUTERNAME;os="windows";version=$os.Caption+" "+$os.Version;architecture=$arch;cpu=$cpu.Name;logicalCpu=$system.NumberOfLogicalProcessors;memoryMiB=[Math]::Floor($system.TotalPhysicalMemory/1MB);diskMiB=[Math]::Floor($disk.Size/1MB);addresses=$ips;backends=$backends} | ConvertTo-Json -Compress',
].join("\n");
