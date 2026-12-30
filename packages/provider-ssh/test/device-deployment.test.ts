import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { deployDevice } from "../src/device-deployment.js";
import { command } from "../src/ssh-command.js";

const fixture = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock("ssh2", () => ({
  default: { Client: vi.fn(() => fixture.client) },
}));
vi.mock("../src/ssh-command.js", async (original) => ({
  ...(await original<typeof import("../src/ssh-command.js")>()),
  command: vi.fn(),
}));

it.each([
  {
    system: "CYGWIN_NT-10.0-26100 x86_64",
    home: "/home/Build User",
    windowsHome: "C:/cygwin64/home/Build User",
    powerShell: true,
    architecture: "amd64",
  },
  {
    system: "",
    home: "/C:/Users/Build User",
    windowsHome: "C:/Users/Build User",
    powerShell: false,
    architecture: "amd64",
  },
  {
    system: "CYGWIN_NT-10.0-26100 x86_64",
    home: "/home/Build User",
    windowsHome: "C:/cygwin64/home/Build User",
    powerShell: true,
    architecture: "arm64",
  },
  {
    system: "",
    home: "/C:/Users/Build User",
    windowsHome: "C:/Users/Build User",
    powerShell: true,
    architecture: "arm64",
  },
])(
  "installs from the Windows path for $home on $architecture with runtime=$powerShell",
  async ({ system, home, windowsHome, powerShell, architecture }) => {
    const folder = await mkdtemp(join(tmpdir(), "hitchlet-ssh-"));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const local = join(folder, "hitchlet.exe");
    await writeFile(local, "installer");
    await writeFile(local + ".pwsh.zip", "runtime");
    let uploaded = "";
    const uploads: string[] = [];
    const sftp = {
      realpath: (_: string, done: (error: null, path: string) => void) =>
        done(null, home),
      createWriteStream(path: string) {
        uploads.push(path);
        if (path.endsWith(".exe")) uploaded = path;
        return new Writable({ write: (_, __, done) => done() });
      },
      unlink: vi.fn((_: string, done: () => void) => done()),
    };
    const client = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      connect(options: { hostVerifier: (key: Buffer) => boolean }) {
        expect(options.hostVerifier(Buffer.from("test-host"))).toBe(true);
        queueMicrotask(() => client.emit("ready"));
      },
      sftp: (done: (error: null, channel: typeof sftp) => void) =>
        done(null, sftp),
    });
    fixture.client = client;
    const identity = "2e0263bf-753a-46fd-a089-6cfed050f44b";
    const installId = "950bbfa2-f429-48f7-8876-5c941f982a47";
    const commands: string[] = [];
    vi.mocked(command).mockImplementation(
      async (_, program, input, ___, exchange) => {
        if (program === "uname -s -m")
          return { code: system ? 0 : 1, output: system };
        if (program.startsWith("cygpath ")) {
          commands.push(program);
          return {
            code: 0,
            output: uploaded.replace(home, windowsHome) + "\r\n",
          };
        }
        if (!exchange) {
          expect(program).toContain("if defined PROCESSOR_ARCHITEW6432");
          expect(program).toContain("%PROCESSOR_ARCHITECTURE%");
          return {
            code: 0,
            output: "Windows " + architecture.toUpperCase() + "\r\n",
          };
        }
        commands.push(program);
        expect(JSON.parse(input!).args).toContain("生产机 & Test");
        await exchange(
          JSON.stringify({
            identity,
            ...(powerShell ? { powerShell: true } : {}),
            request:
              "-----BEGIN CERTIFICATE REQUEST-----\nAQ==\n-----END CERTIFICATE REQUEST-----",
          }),
        );
        return { code: 0, output: "" };
      },
    );
    const executable = vi.fn(() => local);
    const result = await deployDevice(
      {
        host: "127.0.0.1",
        port: 22,
        servicePort: 9443,
        username: "fixture",
        name: "生产机 & Test",
        auth: { type: "password", password: "fixture" },
      },
      installId,
      executable,
      true,
      async (request) => {
        expect(request).not.toHaveProperty("powerShell");
        return {
          binding: "test-binding",
          material: {
            installationId: installId,
            ca: "test-ca",
            certificate: "test-certificate",
          },
        };
      },
    );
    expect(result).toMatchObject({ status: "installed", identity });
    expect(executable).toHaveBeenCalledWith("windows", architecture);
    expect(uploaded).toMatch(/\/\.hitchlet-[\da-f-]+\.exe$/u);
    expect(commands.slice(0, -1)).toEqual(
      system ? ["cygpath -am -- '" + uploaded + "'"] : [],
    );
    expect(commands.at(-1)).toContain(uploaded.replace(home, windowsHome));
    expect(commands.at(-1)).toContain("install --ssh");
    expect(commands.at(-1)).not.toContain("生产机 & Test");
    expect(uploads).toEqual(
      powerShell ? [uploaded, uploaded + ".pwsh.zip"] : [uploaded],
    );
    for (const path of uploads) {
      expect(sftp.unlink).toHaveBeenCalledWith(path, expect.any(Function));
    }
  },
);
