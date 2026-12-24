// @vitest-environment jsdom
import React from "react";
import { act } from "react";
import { ImageSetup } from "./ImageSetup.js";
import type { ManagementUI } from "./ManagementUI.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputeClientError,
  HitchletClient,
  type AuthenticatedPrincipal,
} from "@hitchlet/sdk";
import { AdminPanel } from "./AdminPanel.js";
import { ManagementConsole } from "./ManagementConsole.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const imageId = "00000000-0000-4000-8000-000000000001";
const versionId = "00000000-0000-4000-8000-000000000002";
const artifactId = "00000000-0000-4000-8000-000000000003";
const runId = "00000000-0000-4000-8000-000000000004";
const principal: AuthenticatedPrincipal = {
  consumerId: "00000000-0000-4000-8000-000000000005",
  role: "admin",
  scopes: [
    "tickets:read",
    "tickets:write",
    "tickets:revoke",
    "images:read",
    "events:read",
  ],
  source: "session",
};
const roots: Root[] = [];

function successfulFixture() {
  const client = new HitchletClient("https://controller.test", {
    fetch: async () => Response.json([]),
  });
  vi.spyOn(client.admin, "imageVersions").mockResolvedValue([
    {
      id: versionId,
      imageId,
      imageName: "Linux runtime",
      description: "fixture",
      version: "v1",
      status: "validating",
      entityVersion: 7,
      createdAtMs: 1,
      updatedAtMs: 2,
      publishedAtMs: null,
      artifacts: [
        {
          id: artifactId,
          architecture: "amd64",
          digest: `sha256:${"a".repeat(64)}`,
          minimumResources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        },
      ],
    },
  ]);
  vi.spyOn(client.admin, "machines").mockResolvedValue([]);
  vi.spyOn(client.admin, "nodes").mockResolvedValue([]);
  vi.spyOn(client.admin, "networkProfiles").mockResolvedValue([]);
  vi.spyOn(client.admin, "draftVersion").mockResolvedValue({
    version: {
      id: versionId,
      imageId,
      imageName: "Linux runtime",
      description: "fixture",
      version: "v1",
      status: "validating",
      entityVersion: 7,
      manifest: {},
      createdAtMs: 1,
      updatedAtMs: 2,
    },
    artifacts: [
      {
        id: artifactId,
        provider: "docker",
        kind: "container",
        architecture: "amd64",
        guestOs: "linux",
        artifactRef: `registry.test/image@sha256:${"a".repeat(64)}`,
        digest: `sha256:${"a".repeat(64)}`,
        minimumResources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        requirements: {
          bootstrap: {
            mechanism: "cloud-init",
            contractVersion: "1",
            identityReset: true,
          },
          requiredCapabilities: [],
        },
        access: {
          accessProtocols: ["ssh"],
          ports: [22],
          account: "worker",
          allowedSourceCidrs: [],
          discovery: "test",
          readiness: "test",
        },
      },
    ],
  });
  vi.spyOn(client.admin, "validationHistory").mockResolvedValue([
    {
      id: runId,
      imageArtifactId: artifactId,
      nodeId: "00000000-0000-4000-8000-000000000006",
      state: "succeeded",
      testOutcome: "passed",
      cleanupStatus: "complete",
      reportId: runId,
      deadlineMs: 9999,
      finishedAtMs: 2,
      version: 3,
      createdAtMs: 1,
      updatedAtMs: 2,
    },
  ]);
  const publish = vi.spyOn(client.admin, "publish");
  return { client, publish };
}

async function mountPanel(client: HitchletClient, selectExistingRun = true) {
  const element = document.createElement("div");
  const root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(<AdminPanel client={client} principal={principal} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  if (selectExistingRun) {
    const runPicker = [...element.querySelectorAll("select")].find((select) =>
      select.textContent?.includes(runId.slice(0, 8)),
    );
    await act(async () => {
      if (!runPicker)
        throw new Error("Validation run selector was not rendered");
      runPicker.value = runId;
      runPicker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  return element;
}

async function clickPublish(element: Element) {
  const button = [...element.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("按当前entityVersion发布"),
  );
  if (!button) throw new Error("Publish control was not rendered");
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  const { act: reactAct } = await import("react");
  await reactAct(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("administrator validation workflow", () => {
  it("reports an expired admin session from its read projections", async () => {
    const client = new HitchletClient("https://controller.test", {
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "unauthenticated",
              message: "expired",
              requestId: "00000000-0000-4000-8000-000000000099",
              details: {},
              retryable: false,
            },
          },
          { status: 401 },
        ),
    });
    const onUnauthorized = vi.fn();
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    await act(async () => {
      root.render(
        <AdminPanel
          client={client}
          principal={principal}
          onUnauthorized={onUnauthorized}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(onUnauthorized.mock.calls[0]?.[0]).toMatchObject({
      statusCode: 401,
    });
  });

  it("keeps publish disabled when a passed test still has blocked cleanup", async () => {
    const client = new HitchletClient("https://controller.test");
    vi.spyOn(client.admin, "imageVersions").mockResolvedValue([
      {
        id: versionId,
        imageId,
        imageName: "Linux runtime",
        description: "fixture",
        version: "v1",
        status: "validating",
        entityVersion: 7,
        createdAtMs: 1,
        updatedAtMs: 2,
        publishedAtMs: null,
        artifacts: [
          {
            id: artifactId,
            architecture: "amd64",
            digest: `sha256:${"a".repeat(64)}`,
            minimumResources: {
              cpuMillis: 1000,
              memoryMiB: 1024,
              scratchMiB: 0,
            },
          },
        ],
      },
    ]);
    vi.spyOn(client.admin, "machines").mockResolvedValue([]);
    vi.spyOn(client.admin, "nodes").mockResolvedValue([]);
    vi.spyOn(client.admin, "networkProfiles").mockResolvedValue([]);
    vi.spyOn(client.admin, "draftVersion").mockResolvedValue({
      version: {
        id: versionId,
        imageId,
        imageName: "Linux runtime",
        description: "fixture",
        version: "v1",
        status: "validating",
        entityVersion: 7,
        manifest: {},
        createdAtMs: 1,
        updatedAtMs: 2,
      },
      artifacts: [
        {
          id: artifactId,
          provider: "docker",
          kind: "container",
          architecture: "amd64",
          guestOs: "linux",
          artifactRef: `registry.test/image@sha256:${"a".repeat(64)}`,
          digest: `sha256:${"a".repeat(64)}`,
          minimumResources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
          requirements: {
            bootstrap: {
              mechanism: "cloud-init",
              contractVersion: "1",
              identityReset: true,
            },
            requiredCapabilities: [],
          },
          access: {
            accessProtocols: ["ssh"],
            ports: [22],
            account: "worker",
            allowedSourceCidrs: [],
            discovery: "test",
            readiness: "test",
          },
        },
      ],
    });
    vi.spyOn(client.admin, "validationHistory").mockResolvedValue([
      {
        id: runId,
        imageArtifactId: artifactId,
        nodeId: "00000000-0000-4000-8000-000000000006",
        state: "releasing",
        testOutcome: "passed",
        cleanupStatus: "blocked",
        reportId: runId,
        deadlineMs: 9999,
        finishedAtMs: null,
        version: 2,
        createdAtMs: 1,
        updatedAtMs: 2,
      },
    ]);
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    await act(async () => {
      root.render(<AdminPanel client={client} principal={principal} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const runPicker = [...element.querySelectorAll("select")].find((select) =>
      select.textContent?.includes(runId.slice(0, 8)),
    );
    await act(async () => {
      if (!runPicker)
        throw new Error("Validation run selector was not rendered");
      runPicker.value = runId;
      runPicker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const publish = [...element.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("按当前entityVersion发布"),
    );
    expect(element.textContent).toContain("test passed");
    expect(element.textContent).toContain("cleanup blocked");
    expect(publish?.disabled).toBe(true);
  });

  it("publishes only the selected cleaned run with the current entity version", async () => {
    const { client, publish } = successfulFixture();
    publish.mockResolvedValue({
      versionId,
      status: "published",
      entityVersion: 8,
    });
    const element = await mountPanel(client);
    await clickPublish(element);
    expect(publish).toHaveBeenCalledWith(
      versionId,
      7,
      expect.any(String),
      expect.any(Function),
    );
    expect(element.textContent).toContain("已发布 version");
  });

  it("refreshes version state and surfaces a publish CAS conflict without retrying", async () => {
    const { ComputeClientError } = await import("@hitchlet/sdk");
    const { client, publish } = successfulFixture();
    publish.mockRejectedValue(
      new ComputeClientError({
        code: "STORAGE_CAS_FAILED",
        message: "entity changed",
        statusCode: 412,
      }),
    );
    const element = await mountPanel(client);
    await clickPublish(element);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(client.admin.imageVersions).toHaveBeenCalledTimes(2);
    expect(element.textContent).toContain("entity changed");
  });

  it("requires a succeeded validation run before enabling publish", async () => {
    const { client, publish } = successfulFixture();
    vi.spyOn(client.admin, "validationHistory").mockResolvedValue([
      {
        id: runId,
        imageArtifactId: artifactId,
        nodeId: "00000000-0000-4000-8000-000000000006",
        state: "failed",
        testOutcome: "passed",
        cleanupStatus: "complete",
        reportId: runId,
        deadlineMs: 9999,
        finishedAtMs: 2,
        version: 3,
        createdAtMs: 1,
        updatedAtMs: 2,
      },
    ]);
    const element = await mountPanel(client);
    const button = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("按当前entityVersion发布"),
    );
    expect(button?.disabled).toBe(true);
    expect(publish).not.toHaveBeenCalled();
  });

  it("starts polling a selected queued receipt after its delayed history arrives", async () => {
    const { client } = successfulFixture();
    const nodeId = "00000000-0000-4000-8000-000000000006";
    const profileId = "00000000-0000-4000-8000-000000000007";
    vi.spyOn(client.admin, "imageVersions")
      .mockResolvedValueOnce([
        {
          id: versionId,
          imageId,
          imageName: "Linux runtime",
          description: "fixture",
          version: "v1",
          status: "draft",
          entityVersion: 1,
          createdAtMs: 1,
          updatedAtMs: 1,
          publishedAtMs: null,
          artifacts: [
            {
              id: artifactId,
              architecture: "amd64",
              digest: `sha256:${"a".repeat(64)}`,
              minimumResources: {
                cpuMillis: 1000,
                memoryMiB: 1024,
                scratchMiB: 0,
              },
            },
          ],
        },
      ])
      .mockResolvedValue([
        {
          id: versionId,
          imageId,
          imageName: "Linux runtime",
          description: "fixture",
          version: "v1",
          status: "validating",
          entityVersion: 2,
          createdAtMs: 1,
          updatedAtMs: 2,
          publishedAtMs: null,
          artifacts: [
            {
              id: artifactId,
              architecture: "amd64",
              digest: `sha256:${"a".repeat(64)}`,
              minimumResources: {
                cpuMillis: 1000,
                memoryMiB: 1024,
                scratchMiB: 0,
              },
            },
          ],
        },
      ]);
    vi.spyOn(client.admin, "nodes").mockResolvedValue([
      {
        id: nodeId,
        machineId: "00000000-0000-4000-8000-000000000008",
        name: "node-a",
        backendKind: "docker",
        providerConnectionId: "00000000-0000-4000-8000-000000000009",
        runtimeIdentityId: "00000000-0000-4000-8000-000000000010",
        poolId: "00000000-0000-4000-8000-000000000011",
        admission: "enabled",
        observedHealth: "healthy",
        capabilities: {
          verified: true,
          expiresAt: null,
          architectures: ["amd64"],
          guestOs: ["linux"],
          resourceKinds: ["container"],
          supportedAccess: ["ssh"],
        },
        observedAtMs: 3,
        version: 2,
      },
    ]);
    vi.spyOn(client.admin, "networkProfiles").mockResolvedValue([
      {
        id: profileId,
        name: "restricted",
        kind: "network",
        status: "active",
        currentRevisionId: "00000000-0000-4000-8000-000000000012",
        version: 1,
        revision: 1,
        protocol: null,
        config: {
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
        },
        secretVersionRef: null,
        createdAtMs: 1,
      },
    ]);
    let historyCalls = 0;
    let releaseDelayedHistory!: () => void;
    const delayedHistory = new Promise<void>((resolve) => {
      releaseDelayedHistory = resolve;
    });
    const history = vi
      .spyOn(client.admin, "validationHistory")
      .mockImplementation(async () => {
        historyCalls += 1;
        if (historyCalls === 1) return [];
        if (historyCalls <= 3) {
          await delayedHistory;
          return [
            {
              id: runId,
              imageArtifactId: artifactId,
              nodeId,
              state: "queued",
              testOutcome: "pending",
              cleanupStatus: "pending",
              reportId: null,
              deadlineMs: 9999,
              finishedAtMs: null,
              version: historyCalls,
              createdAtMs: 3,
              updatedAtMs: historyCalls,
            },
          ];
        }
        const cleaned = historyCalls >= 4;
        return [
          {
            id: runId,
            imageArtifactId: artifactId,
            nodeId,
            state: cleaned ? "succeeded" : "running",
            testOutcome: cleaned ? "passed" : "pending",
            cleanupStatus: cleaned ? "complete" : "running",
            reportId: cleaned ? runId : null,
            deadlineMs: 9999,
            finishedAtMs: cleaned ? 5 : null,
            version: historyCalls,
            createdAtMs: 3,
            updatedAtMs: historyCalls,
          },
        ];
      });
    const schedule = vi
      .spyOn(client.admin, "scheduleValidation")
      .mockResolvedValue({
        validationId: runId,
        allocationId: null,
        operationId: null,
        state: "queued",
        scheduler: "queued",
        blockReason: null,
        testOutcome: "pending",
        cleanupStatus: "pending",
        deadlineMs: 9999,
      });
    const element = await mountPanel(client, false);
    const scheduleButton = [...element.querySelectorAll("button")].find(
      (item) => item.textContent?.includes("安排验证"),
    );
    expect(scheduleButton?.disabled).toBe(false);
    await act(async () => {
      scheduleButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(schedule).toHaveBeenCalledWith(
      versionId,
      expect.objectContaining({
        imageArtifactId: artifactId,
        nodeId,
        networkProfileId: profileId,
        resources: expect.objectContaining({
          request: { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 2048 },
          scratchEnforcement: "best_effort",
        }),
      }),
      expect.any(String),
      expect.any(Function),
    );
    expect(element.textContent).toContain(runId);
    expect(element.textContent).toContain("持续读取这次原始 run 的结果");
    expect(historyCalls).toBeGreaterThanOrEqual(2);
    releaseDelayedHistory();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const runPicker = [...element.querySelectorAll("select")].find((select) =>
      select.textContent?.includes(runId.slice(0, 8)),
    );
    expect(runPicker?.value).toBe(runId);
    expect(element.textContent).toContain("succeeded");
    expect(element.textContent).toContain("cleanup complete");
    expect(history).toHaveBeenCalledTimes(4);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("refreshes validation history after an unknown result without resubmitting", async () => {
    const { ComputeClientError } = await import("@hitchlet/sdk");
    const { client } = successfulFixture();
    const nodeId = "00000000-0000-4000-8000-000000000006";
    const profileId = "00000000-0000-4000-8000-000000000007";
    vi.spyOn(client.admin, "imageVersions").mockResolvedValue([
      {
        id: versionId,
        imageId,
        imageName: "Linux runtime",
        description: "fixture",
        version: "v1",
        status: "draft",
        entityVersion: 2,
        createdAtMs: 1,
        updatedAtMs: 2,
        publishedAtMs: null,
        artifacts: [
          {
            id: artifactId,
            architecture: "amd64",
            digest: `sha256:${"a".repeat(64)}`,
            minimumResources: {
              cpuMillis: 1000,
              memoryMiB: 1024,
              scratchMiB: 0,
            },
          },
        ],
      },
    ]);
    vi.spyOn(client.admin, "nodes").mockResolvedValue([
      {
        id: nodeId,
        machineId: "00000000-0000-4000-8000-000000000008",
        name: "node-a",
        backendKind: "docker",
        providerConnectionId: "00000000-0000-4000-8000-000000000009",
        runtimeIdentityId: "00000000-0000-4000-8000-000000000010",
        poolId: "00000000-0000-4000-8000-000000000011",
        admission: "enabled",
        observedHealth: "healthy",
        capabilities: {
          verified: true,
          expiresAt: null,
          architectures: ["amd64"],
          guestOs: ["linux"],
          resourceKinds: ["container"],
          supportedAccess: ["ssh"],
        },
        observedAtMs: 3,
        version: 2,
      },
    ]);
    vi.spyOn(client.admin, "networkProfiles").mockResolvedValue([
      {
        id: profileId,
        name: "restricted",
        kind: "network",
        status: "active",
        currentRevisionId: "00000000-0000-4000-8000-000000000012",
        version: 1,
        revision: 1,
        protocol: null,
        config: {
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
        },
        secretVersionRef: null,
        createdAtMs: 1,
      },
    ]);
    const history = vi
      .spyOn(client.admin, "validationHistory")
      .mockResolvedValue([]);
    const schedule = vi
      .spyOn(client.admin, "scheduleValidation")
      .mockRejectedValue(
        new ComputeClientError({
          code: "NETWORK_RESULT_UNKNOWN",
          message: "unknown result",
          retryable: true,
        }),
      );
    const element = await mountPanel(client, false);
    const button = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("安排验证"),
    );
    await act(async () => {
      button?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledTimes(2);
    expect(element.textContent).toContain(
      "验证请求结果未知，已刷新validationHistory",
    );
    expect(element.textContent).toContain("不会自动重发或新建验证");
  });
});

it("clears a rejected publish intent from management recovery storage", async () => {
  const publishKeys: string[] = [];
  const versions = [
    {
      id: versionId,
      imageId,
      imageName: "Linux runtime",
      description: "fixture",
      version: "v1",
      status: "validating" as const,
      entityVersion: 7,
      createdAtMs: 1,
      updatedAtMs: 2,
      publishedAtMs: null,
      artifacts: [
        {
          id: artifactId,
          architecture: "amd64",
          digest: `sha256:${"a".repeat(64)}`,
          minimumResources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        },
      ],
    },
  ];
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/admin/overview")
        return Response.json({
          observedAtMs: 1,
          phases: {},
          cleanupBlocked: 0,
          unknownOperations: 0,
          machines: [],
          initialization: {
            connections: 0,
            machines: 0,
            nodes: 0,
            publishedVersions: 0,
          },
        });
      if (path === "/v1/admin/image-versions") return Response.json(versions);
      if (path === "/v1/admin/nodes" || path === "/v1/network-profiles")
        return Response.json([]);
      if (path === `/v1/admin/image-versions/${versionId}`)
        return Response.json({
          version: {
            id: versionId,
            imageId,
            imageName: "Linux runtime",
            description: "fixture",
            version: "v1",
            status: "validating",
            entityVersion: 7,
            manifest: {},
            createdAtMs: 1,
            updatedAtMs: 2,
          },
          artifacts: [
            {
              id: artifactId,
              provider: "docker",
              kind: "container",
              architecture: "amd64",
              guestOs: "linux",
              artifactRef: `registry.test/image@sha256:${"a".repeat(64)}`,
              digest: `sha256:${"a".repeat(64)}`,
              minimumResources: {
                cpuMillis: 1000,
                memoryMiB: 1024,
                scratchMiB: 0,
              },
              requirements: {
                bootstrap: {
                  mechanism: "cloud-init",
                  contractVersion: "1",
                  identityReset: true,
                },
                requiredCapabilities: [],
              },
              access: {
                accessProtocols: ["ssh"],
                ports: [22],
                account: "worker",
                allowedSourceCidrs: [],
                discovery: "test",
                readiness: "test",
              },
            },
          ],
        });
      if (path === `/v1/admin/image-versions/${versionId}/validations`)
        return Response.json([
          {
            id: runId,
            imageArtifactId: artifactId,
            nodeId: "00000000-0000-4000-8000-000000000006",
            state: "succeeded",
            testOutcome: "passed",
            cleanupStatus: "complete",
            reportId: runId,
            deadlineMs: 9999,
            finishedAtMs: 2,
            version: 3,
            createdAtMs: 1,
            updatedAtMs: 2,
          },
        ]);
      if (
        path === `/v1/image-versions/${versionId}/publish` &&
        init?.method === "POST"
      ) {
        publishKeys.push(
          new Headers(init.headers).get("Idempotency-Key") ?? "",
        );
        return Response.json(
          {
            error: {
              code: "STORAGE_CAS_FAILED",
              message: "entity changed",
              requestId: principal.consumerId,
              details: {},
              retryable: false,
            },
          },
          { status: 412 },
        );
      }
      return Response.json([]);
    },
  });
  const element = document.createElement("div");
  const root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(
      <ManagementConsole
        client={client}
        principal={principal}
        onCredentialIssued={() => {}}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await maintenanceClick(element, "验证、机器与系统维护");
  await selectMaintenanceRun(element);
  await clickPublish(element);
  expect(publishKeys).toHaveLength(1);
  expect(element.textContent).toContain("entity changed");
  expect(
    sessionStorage.getItem(
      `hitchlet.management.requests.${principal.consumerId}`,
    ),
  ).toBe("[]");
  expect(
    sessionStorage.getItem(
      `hitchlet.management.pending.${principal.consumerId}`,
    ),
  ).toBe("[]");
});

async function maintenanceFixture(connected = true) {
  const { client, publish } = successfulFixture();
  vi.spyOn(client, "withManagementPreparation").mockReturnValue(client);
  vi.spyOn(client.admin.management, "overview").mockRejectedValue(
    new ComputeClientError({
      code: "storage_unavailable",
      message: "overview 503",
      statusCode: 503,
      requestId: principal.consumerId,
      retryable: true,
    }),
  );
  publish.mockResolvedValue({
    versionId,
    status: "published",
    entityVersion: 8,
  });
  const element = document.createElement("div"),
    root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(
      <ManagementConsole
        client={client}
        principal={principal}
        connected={connected}
        onCredentialIssued={() => {}}
      />,
    );
    await new Promise((r) => setTimeout(r, 0));
  });
  await maintenanceClick(element, "验证、机器与系统维护");
  return { client, publish, element };
}
function maintenanceButton(element: Element, label: string) {
  const b = [...element.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(label),
  );
  if (!b) throw new Error(`Missing ${label}`);
  return b;
}
async function maintenanceClick(element: Element, label: string) {
  await act(async () => {
    maintenanceButton(element, label).click();
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function selectMaintenanceRun(element: Element) {
  const select = [...element.querySelectorAll("select")].find((s) =>
    s.textContent?.includes(runId.slice(0, 8)),
  )!;
  await act(async () => {
    select.value = runId;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("does not publish cached image success after its own list read fails, and recovers by reading its target again", async () => {
  const f = await maintenanceFixture();
  await selectMaintenanceRun(f.element);
  expect(maintenanceButton(f.element, "按当前entityVersion发布").disabled).toBe(
    false,
  );
  const versions = await f.client.admin.imageVersions();
  vi.mocked(f.client.admin.imageVersions).mockRejectedValue(
    new Error("image read unavailable"),
  );
  await maintenanceClick(f.element, "刷新管理数据");
  expect(f.element.textContent).toContain("image read unavailable");
  await clickPublish(f.element);
  expect(f.publish).not.toHaveBeenCalled();
  vi.mocked(f.client.admin.imageVersions).mockResolvedValue(versions);
  await maintenanceClick(f.element, "刷新管理数据");
  await selectMaintenanceRun(f.element);
  await clickPublish(f.element);
  expect(f.publish).toHaveBeenCalledTimes(1);
});

it("does not reuse a passed run or artifact when the newly selected target history fails", async () => {
  const f = await maintenanceFixture();
  await selectMaintenanceRun(f.element);
  const versions = await f.client.admin.imageVersions();
  const history = await f.client.admin.validationHistory(versionId);
  vi.mocked(f.client.admin.validationHistory).mockRejectedValue(
    new Error("target history unavailable"),
  );
  vi.mocked(f.client.admin.imageVersions).mockResolvedValue(
    versions.map((v) => ({ ...v, entityVersion: 8 })),
  );
  await maintenanceClick(f.element, "刷新管理数据");
  expect(f.element.textContent).toContain("target history unavailable");
  expect(maintenanceButton(f.element, "按当前entityVersion发布").disabled).toBe(
    true,
  );
  await clickPublish(f.element);
  expect(f.publish).not.toHaveBeenCalled();
  vi.mocked(f.client.admin.validationHistory).mockResolvedValue(history);
  await maintenanceClick(f.element, "刷新管理数据");
  await selectMaintenanceRun(f.element);
  expect(maintenanceButton(f.element, "按当前entityVersion发布").disabled).toBe(
    false,
  );
  await clickPublish(f.element);
  expect(f.publish).toHaveBeenCalledWith(
    versionId,
    8,
    expect.any(String),
    expect.any(Function),
  );
});

it("refreshes the selected published alias normally instead of leaving it unloaded on same-version refresh", async () => {
  const f = await maintenanceFixture();
  const versions = await f.client.admin.imageVersions();
  vi.mocked(f.client.admin.imageVersions).mockResolvedValue(
    versions.map((v) => ({ ...v, status: "published" })),
  );
  const aliases = vi
    .spyOn(f.client.admin, "imageAliases")
    .mockResolvedValue([]);
  await maintenanceClick(f.element, "刷新管理数据");
  expect(maintenanceButton(f.element, "确认更新别名到所选版本").disabled).toBe(
    false,
  );
  expect(aliases).toHaveBeenCalledTimes(1);
  await maintenanceClick(f.element, "刷新管理数据");
  expect(maintenanceButton(f.element, "确认更新别名到所选版本").disabled).toBe(
    false,
  );
  expect(aliases).toHaveBeenCalledTimes(2);
});

const cacheNodeA = "00000000-0000-4000-8000-0000000000a1";
const cacheNodeB = "00000000-0000-4000-8000-0000000000b1";
const cacheAlternateOperation = "00000000-0000-4000-8000-0000000000a3";
const cacheOperationA = "00000000-0000-4000-8000-0000000000a2";
const cacheOperationB = "00000000-0000-4000-8000-0000000000b2";
const cacheErrorText = "原缓存回执读取失败；当前状态未知，请刷新后检查原操作。";

function cacheReceipt(
  operationId: string,
  nodeId: string,
  state: "succeeded" | "running" | "failed",
  attemptCount: number,
) {
  return {
    operationId,
    nodeId,
    artifactId,
    kind: "image-cache.pull" as const,
    state,
    attemptCount,
    nextCheckAtMs: 3,
    cache: null,
    diagnostic: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function cacheFixture() {
  const { client } = successfulFixture();
  const node = (id: string, name: string) => ({
    id,
    machineId: "00000000-0000-4000-8000-000000000006",
    name,
    backendKind: "docker" as const,
    providerConnectionId: "00000000-0000-4000-8000-000000000009",
    runtimeIdentityId: "00000000-0000-4000-8000-000000000010",
    poolId: "00000000-0000-4000-8000-000000000011",
    admission: "enabled" as const,
    observedHealth: "healthy" as const,
    capabilities: {
      verified: true,
      expiresAt: null,
      architectures: ["amd64" as const],
      guestOs: ["linux" as const],
      resourceKinds: ["container" as const],
      supportedAccess: ["ssh" as const],
    },
    observedAtMs: 3,
    version: 2,
  });
  vi.mocked(client.admin.nodes).mockResolvedValue([
    node(cacheNodeA, "node-a"),
    node(cacheNodeB, "node-b"),
  ]);
  const operation = (nId: string, opId: string) => ({
    id: opId,
    ticketId: null,
    nodeId: nId,
    runtimeIdentityId: "00000000-0000-4000-8000-000000000010",
    connectionRevisionId: null,
    kind: "image-cache.pull",
    state: "succeeded" as const,
    attemptCount: 1,
    version: 2,
    nextCheckAtMs: 3,
    updatedAtMs: 3,
    errorCode: null,
    retryable: false,
  });
  vi.spyOn(client.admin.management, "operations").mockResolvedValue([
    operation(cacheNodeA, cacheOperationA),
    operation(cacheNodeA, cacheAlternateOperation),
    operation(cacheNodeB, cacheOperationB),
  ]);
  const receipt = vi
    .spyOn(client.admin, "cacheOperationReceipt")
    .mockResolvedValue(
      cacheReceipt(cacheOperationA, cacheNodeA, "succeeded", 1),
    );
  return { client, receipt };
}

async function mountCacheUi(client: HitchletClient) {
  const element = document.createElement("div"),
    root = createRoot(element);
  roots.push(root);
  const ui: ManagementUI = {
    client,
    principal,
    disabled: false,
    action: async (_label, work) => {
      await work("cache-test-key");
      return true;
    },
  };
  await act(async () => {
    root.render(<ImageSetup {...ui} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return element;
}

function cacheSelect(element: Element, label: string) {
  const found = [...element.querySelectorAll("label")].find((item) =>
    item.textContent?.trim().startsWith(label),
  );
  if (!found)
    throw new Error(`Original cache control ${label} was not rendered`);
  return found.querySelector("select") as HTMLSelectElement;
}

function cacheButton(element: Element, label = "检查原缓存回执") {
  const button = [...element.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing ${label}`);
  return button;
}

async function cacheAction(run: () => void) {
  await act(async () => {
    run();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function cacheChoose(element: Element, label: string, value: string) {
  await cacheAction(() => {
    const select = cacheSelect(element, label);
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function cacheCheck(element: Element) {
  await cacheAction(() => cacheButton(element).click());
}

describe("image-management original cache receipt", () => {
  it("shows the original receipt for the current selection and keeps the SDK call bound to the selected node and operation", async () => {
    const { client, receipt } = cacheFixture();
    const element = await mountCacheUi(client);
    await cacheChoose(element, "Node", cacheNodeA);
    await cacheChoose(element, "原缓存操作", cacheOperationA);
    expect(cacheButton(element).disabled).toBe(false);
    await cacheCheck(element);
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledWith(cacheNodeA, cacheOperationA);
    expect(element.textContent).toContain(
      `操作 ${cacheOperationA} · succeeded · 尝试 1`,
    );
    expect(element.querySelector('[role="alert"]')).toBeNull();
  });

  it("drops a late successful response after the node selection changed and shows no error either", async () => {
    const { client, receipt } = cacheFixture();
    const pending = deferred<ReturnType<typeof cacheReceipt>>();
    receipt.mockReturnValue(pending.promise);
    const element = await mountCacheUi(client);
    await cacheChoose(element, "Node", cacheNodeA);
    await cacheChoose(element, "原缓存操作", cacheOperationA);
    await cacheCheck(element);
    expect(receipt).toHaveBeenCalledWith(cacheNodeA, cacheOperationA);
    // Switching node clears the original operation, so the second check is not sent.
    await cacheChoose(element, "Node", cacheNodeB);
    expect(cacheSelect(element, "原缓存操作").value).toBe("");
    expect(cacheButton(element).disabled).toBe(true);
    await cacheAction(() => {
      pending.resolve(
        cacheReceipt(cacheOperationA, cacheNodeA, "succeeded", 3),
      );
    });
    expect(element.textContent).not.toContain(cacheOperationA);
    expect(element.textContent).not.toContain("尝试 3");
    expect(element.querySelector('[role="alert"]')).toBeNull();
    expect(receipt).toHaveBeenCalledTimes(1);
  });

  it("drops a late failed response after the node selection changed instead of showing the read error", async () => {
    const { client, receipt } = cacheFixture();
    const pending = deferred<ReturnType<typeof cacheReceipt>>();
    receipt.mockReturnValue(pending.promise);
    const element = await mountCacheUi(client);
    await cacheChoose(element, "Node", cacheNodeA);
    await cacheChoose(element, "原缓存操作", cacheOperationA);
    await cacheCheck(element);
    await cacheChoose(element, "Node", cacheNodeB);
    await cacheAction(() => {
      pending.reject(
        new ComputeClientError({
          code: "INVALID_RESPONSE",
          message: "receipt unavailable",
        }),
      );
    });
    expect(element.textContent).not.toContain(cacheErrorText);
    expect(element.querySelector('[role="alert"]')).toBeNull();
    expect(cacheSelect(element, "原缓存操作").value).toBe("");
    expect(cacheButton(element).disabled).toBe(true);
  });

  it("retains the newest read after returning to an operation and checking it twice", async () => {
    const { client, receipt } = cacheFixture();
    const beforeSwitch = deferred<ReturnType<typeof cacheReceipt>>();
    const beforeRepeat = deferred<ReturnType<typeof cacheReceipt>>();
    receipt
      .mockReturnValueOnce(beforeSwitch.promise)
      .mockReturnValueOnce(beforeRepeat.promise)
      .mockResolvedValueOnce(
        cacheReceipt(cacheOperationA, cacheNodeA, "succeeded", 3),
      );

    const element = await mountCacheUi(client);
    await cacheChoose(element, "Node", cacheNodeA);
    await cacheChoose(element, "原缓存操作", cacheOperationA);
    await cacheCheck(element);
    await cacheChoose(element, "原缓存操作", cacheAlternateOperation);
    await cacheChoose(element, "原缓存操作", cacheOperationA);
    await cacheCheck(element);
    await cacheCheck(element);

    const newest = `操作 ${cacheOperationA} · succeeded · 尝试 3`;
    expect(element.textContent).toContain(newest);
    await cacheAction(() =>
      beforeSwitch.resolve(
        cacheReceipt(cacheOperationA, cacheNodeA, "running", 1),
      ),
    );
    expect(element.textContent).toContain(newest);
    await cacheAction(() => beforeRepeat.reject(new Error("superseded read")));
    expect(element.textContent).toContain(newest);
    expect(element.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    {
      method: "prewarm",
      label: "预热精确制品",
      nextNode: cacheNodeB,
      nextOperation: cacheOperationB,
    },
    {
      method: "evict",
      label: "回收无引用缓存",
      nextNode: cacheNodeA,
      nextOperation: cacheAlternateOperation,
    },
  ] as const)(
    "adopts a current $method acceptance but preserves a newer selection and receipt",
    async ({ method, label, nextNode, nextOperation }) => {
      const { client, receipt } = cacheFixture();
      const accepted = {
        state: "queued" as const,
        operationId: cacheOperationA,
      };
      const pending = deferred<typeof accepted>();
      const submit = vi
        .spyOn(client.admin.inventory, method)
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(accepted);
      receipt.mockResolvedValue(
        cacheReceipt(nextOperation, nextNode, "succeeded", 2),
      );

      const element = await mountCacheUi(client);
      await cacheChoose(element, "Node", cacheNodeA);
      await cacheChoose(element, "精确制品", artifactId);
      await cacheAction(() => cacheButton(element, label).click());
      expect(submit).toHaveBeenCalledWith(
        cacheNodeA,
        artifactId,
        "cache-test-key",
      );
      if (nextNode !== cacheNodeA) await cacheChoose(element, "Node", nextNode);
      await cacheChoose(element, "原缓存操作", nextOperation);
      await cacheCheck(element);

      await cacheAction(() => pending.resolve(accepted));
      expect(cacheSelect(element, "原缓存操作").value).toBe(nextOperation);
      expect(element.textContent).toContain(
        `操作 ${nextOperation} · succeeded · 尝试 2`,
      );

      if (nextNode !== cacheNodeA)
        await cacheChoose(element, "Node", cacheNodeA);
      await cacheAction(() => cacheButton(element, label).click());
      expect(cacheSelect(element, "原缓存操作").value).toBe(cacheOperationA);
      expect(submit).toHaveBeenCalledTimes(2);
      expect(element.textContent).not.toContain("尝试 2");
    },
  );
});
