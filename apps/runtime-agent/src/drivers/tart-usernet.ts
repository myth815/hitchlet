import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { access, constants, lstat, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

type Session = Readonly<{
  vmName: string;
  instance?: Readonly<{ macAddress: string }> | undefined;
  userNetSession?: string | undefined;
}>;

const binding = (vm: Session) =>
  z.object({
    session: z.literal(vm.userNetSession),
    vmName: z.literal(vm.vmName),
    mac: z.literal(vm.instance?.macAddress.toLowerCase()),
  });
const endpoint = z.object({
  ipAddress: z.ipv4(),
  sshLoopbackPort: z.number().int().min(1024).max(65535),
});
export type LocalGuestEndpoint = z.output<typeof endpoint>;

const program = fileURLToPath(new URL("./tart-usernet.py", import.meta.url));

export async function checkUserNetLauncher() {
  await access("/usr/bin/python3", constants.X_OK);
  await access(program, constants.R_OK);
}

/** The only resident helper belongs to the original run, not the Runtime process. */
export function launchUserNet(
  vm: Session,
  manifest: string,
  executable: string,
  disks: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  if (!vm.instance || !vm.userNetSession)
    throw Error("tart_usernet_identity_missing");
  const child = spawn(
    "/usr/bin/python3",
    [
      "-I",
      "-B",
      program,
      vm.userNetSession,
      manifest + ".net-exit",
      vm.instance.macAddress,
      executable,
      "--no-graphics",
      ...disks,
      vm.vmName,
    ],
    { cwd, env, detached: true, shell: false, stdio: "ignore" },
  );
  child.unref();
  return child;
}

/** Never substitute a host DHCP entry for a failed private forward. */
export async function observeUserNet(
  vm: Session,
): Promise<LocalGuestEndpoint | undefined> {
  if (!vm.userNetSession || !vm.instance) return;
  const root = "/tmp/hxnet-" + vm.userNetSession;
  const dir = await lstat(root).catch(() => undefined);
  if (!dir?.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    return;
  return new Promise((resolve) => {
    const socket = createConnection(root + "/status");
    let data = "";
    const finish = (value?: LocalGuestEndpoint) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1400, () => finish());
    socket.once("error", () => finish());
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.length > 1024) finish();
    });
    socket.once("end", () => {
      try {
        const result = binding(vm)
          .extend(endpoint.shape)
          .strict()
          .parse(JSON.parse(data));
        finish(endpoint.parse(result));
      } catch {
        finish();
      }
    });
  });
}

export async function userNetExited(
  vm: Session,
  manifest: string,
  wait = false,
) {
  if (!vm.userNetSession) return true;
  if (!vm.instance) return false;
  const end = Date.now() + (wait ? 3200 : 0);
  do {
    try {
      const state = JSON.parse(await readFile(manifest + ".net-exit", "utf8"));
      if (binding(vm).strict().safeParse(state).success) return true;
    } catch {
      /* A missing receipt is not a release. */
    }
    if (!wait) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < end);
  return false;
}
