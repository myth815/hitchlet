import { createHash } from "node:crypto";
import { command, fingerprint } from "./ssh-command.js";
import type { CommandResult } from "./ssh-command.js";
import ssh2, { type Client, type ClientChannel } from "ssh2";
import type {
  HostCleanupTarget,
  HostManagedAccount,
} from "@hitchlet/contracts/admin";
import { renderManagedHostCleanup } from "./enrollment-scripts.js";
const { Client: SshClient, utils } = ssh2;
const WINDOWS_POWERSHELL_STDIN =
  'pwsh.exe -NoLogo -NoProfile -NonInteractive -Command "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))"';

interface SshTarget {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly fingerprint: string;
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
