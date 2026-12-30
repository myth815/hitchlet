import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import ssh2, { type Client, type SFTPWrapper } from "ssh2";
import { type DeviceSshEnrollment } from "@hitchlet/contracts/admin";
import { command, fingerprint } from "./ssh-command.js";
import {
  DeviceCertificateRequestSchema,
  DeviceSshInstallRequestSchema,
  type DeviceTrustMaterial,
} from "@hitchlet/contracts/internal";

type Issue = (
  request: ReturnType<typeof DeviceCertificateRequestSchema.parse>,
) => Promise<{ material: DeviceTrustMaterial; binding: string }>;

type Platform = "linux" | "macos" | "windows";
type Architecture = "amd64" | "arm64";
type Failure = "ssh" | "platform" | "upload" | "install";
const shell = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
async function identify(client: Client) {
  const unix = await command(client, "uname -s -m");
  const [system, arch] = unix.output.trim().split(/\s+/);
  const platform: Platform =
    unix.code === 0 && system === "Linux"
      ? "linux"
      : unix.code === 0 && system === "Darwin"
        ? "macos"
        : "windows";
  const cygwin = unix.code === 0 && system?.startsWith("CYGWIN_NT-") === true;
  let cpu = arch;
  if (platform === "windows") {
    const result = await command(
      client,
      'cmd.exe /d /c "if defined PROCESSOR_ARCHITEW6432 (echo Windows %PROCESSOR_ARCHITEW6432%) else (echo Windows %PROCESSOR_ARCHITECTURE%)"',
    );
    const [os, architecture] = result.output.trim().split(/\s+/);
    if (result.code !== 0 || os !== "Windows")
      throw new Error("Unsupported OS");
    cpu = architecture;
  }
  if (cpu === "x86_64" || cpu === "AMD64")
    return { platform, architecture: "amd64" as const, cygwin };
  if (cpu === "arm64" || cpu === "aarch64" || cpu === "ARM64")
    return { platform, architecture: "arm64" as const, cygwin };
  throw new Error("Unsupported architecture");
}

async function install(
  client: Client,
  input: DeviceSshEnrollment,
  platform: Platform,
  cygwin: boolean,
  path: string,
  installationId: string,
  digest: string,
  uploadPowerShell: () => Promise<void>,
  issue: (
    request: ReturnType<typeof DeviceCertificateRequestSchema.parse>,
  ) => Promise<DeviceTrustMaterial>,
) {
  const host = input.host.includes(":") ? "[" + input.host + "]" : input.host;
  const origin = new URL("https://" + host + ":" + input.servicePort).origin;
  const listen =
    (input.host.includes(":") ? "[::]" : "0.0.0.0") + ":" + input.servicePort;
  const args = [
    "install",
    "--installation-id",
    installationId,
    "--listen",
    listen,
    "--origin",
    origin,
  ];
  if (input.name) args.push("--name", input.name);
  const exchange = async (line: string) => {
    const { powerShell, ...request } = DeviceSshInstallRequestSchema.parse(
      JSON.parse(line),
    );
    if (powerShell) {
      if (platform !== "windows")
        throw new Error("Unexpected Windows runtime request");
      await uploadPowerShell();
    }
    return JSON.stringify(await issue(request));
  };
  if (platform === "windows") {
    const file = path.replace(/^\/([a-z]:\/)/iu, "$1");
    // The native installer reads user input from stdin. Neither the login
    // shell nor an already installed PowerShell is needed to interpret it.
    const program = cygwin
      ? "exec " + shell(file) + " install --ssh"
      : 'cmd.exe /d /s /c ""' + file + '" install --ssh"';
    return command(
      client,
      program,
      JSON.stringify({ args: args.slice(1), digest }) + "\n",
      // A fresh Windows image may need the 105 MiB PS7 archive over this session.
      300_000,
      exchange,
    );
  }
  const hash = platform === "macos" ? "shasum -a 256" : "sha256sum";
  const program = [
    "set -e",
    "file=" + shell(path),
    "actual=$(" + hash + ' "$file")',
    'test "${actual%% *}" = ' + shell(digest),
    'chmod 700 "$file"',
    '"$file" ' + args.map(shell).join(" "),
  ].join("\n");
  const root = await command(client, "id -u");
  const password =
    input.auth.type === "password" ? input.auth.password : undefined;
  const prefix =
    root.output.trim() === "0"
      ? ""
      : password
        ? "sudo -S -p '' -- "
        : "sudo -n -- ";
  return command(
    client,
    prefix + "/bin/sh -c " + shell(program),
    password && root.output.trim() !== "0" ? password + "\n" : undefined,
    90_000,
    exchange,
  );
}

/** Match the known host before authentication. Only a trusted management network
 * may accept a new host in this same handshake. */
export async function deployDevice(
  input: DeviceSshEnrollment,
  installationId: string,
  executable: (platform: Platform, architecture: Architecture) => string,
  allowFirstUse: boolean,
  issue: Issue,
) {
  const client = new ssh2.Client();
  let stage: Failure = "ssh";
  let offered: string | undefined;
  let remote: string | undefined;
  let runtime: string | undefined;
  let sftp: SFTPWrapper | undefined;
  const deadline = setTimeout(() => client.destroy(), 310_000);
  try {
    await new Promise<void>((resolve, reject) => {
      client.on("error", reject);
      client.once("close", () => reject(new Error("SSH closed")));
      client.once("ready", resolve);
      const auth = input.auth;
      client.connect({
        host: input.host,
        port: input.port,
        username: input.username,
        ...(auth.type === "password"
          ? { password: auth.password }
          : {
              privateKey: auth.privateKey,
              ...(auth.passphrase ? { passphrase: auth.passphrase } : {}),
            }),
        readyTimeout: 12_000,
        hostVerifier(key: Buffer) {
          offered = fingerprint(key);
          return input.fingerprint
            ? offered === input.fingerprint
            : allowFirstUse;
        },
      });
    });
    stage = "platform";
    const { platform, architecture, cygwin } = await identify(client);
    stage = "upload";
    const local = executable(platform, architecture);
    const channel = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((error, stream) => (error ? reject(error) : resolve(stream)));
    });
    sftp = channel;
    const home = await new Promise<string>((resolve, reject) => {
      channel.realpath(".", (error, path) =>
        error ? reject(error) : resolve(path),
      );
    });
    remote =
      home.replace(/\/$/u, "") +
      "/.hitchlet-" +
      randomUUID() +
      (platform === "windows" ? ".exe" : "");
    const hash = createHash("sha256");
    const content = createReadStream(local);
    content.on("data", (chunk) => hash.update(chunk));
    await pipeline(
      content,
      channel.createWriteStream(remote, { flags: "wx", mode: 0o700 }),
    );
    stage = "install";
    let executablePath = remote;
    if (cygwin) {
      // Cygwin SFTP paths belong to its own mount table. The installer needs the
      // corresponding Windows path, while cleanup still uses the SFTP path.
      const native = await command(client, "cygpath -am -- " + shell(remote));
      executablePath = native.output.trim();
      if (native.code !== 0 || !executablePath)
        throw new Error("Cannot resolve Windows installation path");
    }
    let issued: { identity: string; binding: string } | undefined;
    const result = await install(
      client,
      input,
      platform,
      cygwin,
      executablePath,
      installationId,
      hash.digest("hex"),
      async () => {
        runtime = remote + ".pwsh.zip";
        await pipeline(
          createReadStream(local + ".pwsh.zip"),
          channel.createWriteStream(runtime, { flags: "wx", mode: 0o600 }),
        );
      },
      async (request) => {
        const { material, binding } = await issue(request);
        issued = { identity: request.identity, binding };
        return material;
      },
    );
    if (result.code !== 0) throw new Error("Device installation failed");
    if (!offered) throw new Error("Missing SSH host identity");
    if (!issued) throw new Error("Missing device certificate request");
    return { status: "installed" as const, ...issued, fingerprint: offered };
  } catch {
    if (offered && input.fingerprint && offered !== input.fingerprint)
      return { status: "failed" as const, stage: "host_changed" as const };
    if (offered && !input.fingerprint && !allowFirstUse)
      return { status: "verify" as const, fingerprint: offered };
    return { status: "failed" as const, stage };
  } finally {
    clearTimeout(deadline);
    if (sftp && remote) {
      const channel = sftp;
      await Promise.all(
        [remote, ...(runtime ? [runtime] : [])].map(
          (path) =>
            new Promise<void>((resolve) => {
              const timeout = setTimeout(resolve, 2000);
              channel.unlink(path, () => {
                clearTimeout(timeout);
                resolve();
              });
            }),
        ),
      );
    }
    client.end();
  }
}
