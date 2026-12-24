import { afterEach, expect, it, vi } from "vitest";
import type {
  HyperVConsoleTarget,
  HyperVConsoleTargets,
  SecretReader,
} from "@hitchlet/runtime-client";
const runtime = vi.hoisted(() => ({ create: vi.fn(), console: vi.fn() }));
vi.mock("../src/bootstrap/providers/runtime/runtime-credentials.js", () => ({
  createHyperVRuntimeClient: runtime.create,
}));
import { createHyperVConsoleExecutor } from "../src/bootstrap/providers/hyperv/hyperv-console.js";
afterEach(() => {
  vi.clearAllMocks();
});
const identity = {
  installationId: "i",
  runtimeIdentityId: "r",
  connectionRevisionId: "c",
  allocationId: "a",
  generation: 1,
  operationId: "o",
  controlVersion: 1,
  purpose: "tenant" as const,
};
function fixture() {
  const expiresAtMs = Date.now() + 60000;
  const ref = "secret:" + "a".repeat(32);
  const profile = {
    switchName: "Default Switch",
    runtimeAgent: {
      id: "afac98ae-0287-43c9-bce3-21ff77918d14",
      baseUrl: "https://synthetic.invalid",
      tokenSecretRef: ref,
      caSecretRef: ref,
      clientCertSecretRef: ref,
      clientKeySecretRef: ref,
    },
    managementDenyRevisionId: "d5b2e7fa-48e5-452d-8f2c-c59e31cf67f2",
    managementDenyRules: [],
  };
  let target: HyperVConsoleTarget | undefined = {
    nodeConfig: { runtimeProfile: profile },
    connectionRevisionId: "current",
    controllerEpoch: 3,
    authorizedUntilMs: expiresAtMs,
  };
  const targets: HyperVConsoleTargets = {
    readHyperVConsoleTarget: vi.fn(async (requested: typeof identity) =>
      requested.installationId === identity.installationId &&
      requested.runtimeIdentityId === identity.runtimeIdentityId &&
      requested.allocationId === identity.allocationId &&
      requested.generation === identity.generation &&
      requested.operationId === identity.operationId &&
      requested.controlVersion === identity.controlVersion &&
      requested.connectionRevisionId === identity.connectionRevisionId
        ? target
        : undefined,
    ),
  };
  runtime.create.mockResolvedValue({
    console: runtime.console,
    consoleCredentials: runtime.console,
  });
  runtime.console.mockResolvedValue({ sent: true });
  const request = {
    identity,
    commandId: "5a0f42b6-94d1-462c-953a-e8cc1622981c",
    expiresAt: new Date(expiresAtMs).toISOString(),
    action: { kind: "access" as const },
  };
  return {
    expiresAtMs,
    profile,
    request,
    targets,
    mutateTarget(next: HyperVConsoleTarget | undefined): void {
      target = next;
    },
    execute: createHyperVConsoleExecutor(targets, {} as SecretReader),
  };
}
it("console resolves only the exact original operation over its current authenticated Node transport", async () => {
  const f = fixture();
  expect(await f.execute(f.request)).toEqual({ sent: true });
  expect(runtime.create.mock.calls[0]![0]).toMatchObject({
    installationId: "i",
    runtimeIdentityId: "r",
    controllerEpoch: 3,
    profile: { switchName: "Default Switch" },
  });
  expect(runtime.console).toHaveBeenCalledWith(f.request);
});
it("bounds the native request deadline to the authorized lease expiry", async () => {
  const f = fixture();
  const authorizedUntilMs = Date.now() + 5000;
  f.mutateTarget({
    nodeConfig: { runtimeProfile: f.profile },
    connectionRevisionId: "current",
    controllerEpoch: 3,
    authorizedUntilMs,
  });
  await expect(f.execute(f.request)).resolves.toEqual({ sent: true });
  expect(runtime.create.mock.calls[0]![0]).toMatchObject({
    deadlineMs: authorizedUntilMs,
  });
  expect(runtime.console).toHaveBeenCalledWith({
    ...f.request,
    expiresAt: new Date(authorizedUntilMs).toISOString(),
  });
});
it("refuses a missing target without resolving credentials or touching native state", async () => {
  const f = fixture();
  f.mutateTarget(undefined);
  await expect(f.execute(f.request)).rejects.toThrow(
    "Console exact active allocation unavailable",
  );
  expect(runtime.create).not.toHaveBeenCalled();
  expect(runtime.console).not.toHaveBeenCalled();
});
it("refuses an invalid node profile without resolving credentials or touching native state", async () => {
  const f = fixture();
  f.mutateTarget({
    nodeConfig: { runtimeProfile: { switchName: "" } },
    connectionRevisionId: "current",
    controllerEpoch: 3,
    authorizedUntilMs: f.expiresAtMs,
  });
  await expect(f.execute(f.request)).rejects.toThrow();
  expect(runtime.create).not.toHaveBeenCalled();
  expect(runtime.console).not.toHaveBeenCalled();
});
it.each([
  [
    "changed controller epoch",
    (f: ReturnType<typeof fixture>, target: HyperVConsoleTarget) => ({
      ...target,
      controllerEpoch: target.controllerEpoch + 1,
    }),
  ],
  [
    "changed connection revision",
    (_f: ReturnType<typeof fixture>, target: HyperVConsoleTarget) => ({
      ...target,
      connectionRevisionId: "replaced",
    }),
  ],
  [
    "changed runtime profile",
    (f: ReturnType<typeof fixture>, target: HyperVConsoleTarget) => ({
      ...target,
      nodeConfig: {
        runtimeProfile: { ...f.profile, switchName: "Other Switch" },
      },
    }),
  ],
  [
    "shortened authorization",
    (f: ReturnType<typeof fixture>, target: HyperVConsoleTarget) => ({
      ...target,
      authorizedUntilMs: f.expiresAtMs - 1,
    }),
  ],
])(
  "rechecks the original target after credentials when the target has %s",
  async (_name, change) => {
    const f = fixture();
    const original = (await f.targets.readHyperVConsoleTarget(
      identity,
    )) as HyperVConsoleTarget;
    runtime.create.mockImplementationOnce(
      async (options: { revalidateAccess(): Promise<void> }) => ({
        console: async (request: typeof f.request) => {
          f.mutateTarget(change(f, original));
          await options.revalidateAccess();
          return runtime.console(request);
        },
      }),
    );
    await expect(f.execute(f.request)).rejects.toThrow(
      "active allocation unavailable",
    );
    expect(runtime.console).not.toHaveBeenCalled();
  },
);
