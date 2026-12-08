import { describe, expect, it } from "vitest";
import { ComputeClientError, HitchletClient } from "../src/index.js";

const id = "00000000-0000-4000-8000-000000000001";

describe("admin SDK commands", () => {
  it("reads missing Machine pressure as unknown instead of using raw usage", async () => {
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: "test" },
      fetch: async () =>
        new Response(
          JSON.stringify([
            {
              machineId: id,
              name: "machine",
              source: "local",
              cloudAccountId: null,
              usageMode: "shared",
              admission: "enabled",
              hostObservation: {
                state: "fresh",
                humanPresence: "present",
                cpuPercent: 1,
                memoryPercent: 99,
                unmanagedActivityHold: null,
                receivedAtMs: 1,
                probeStatus: "partial",
                sessionsComplete: false,
                interactiveSessionCount: 1,
              },
              capacity: { cpuMillis: 1, memoryMiB: 1, scratchMiB: 0 },
              systemReserve: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
              humanUsePolicy: null,
              policySource: "missing",
              physicalUsage: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
              workloadUsage: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
              shutdownDisabledReasons: [],
              holds: [],
              dependencyTree: [],
              canAdmitTenants: false,
              disabledReasons: [],
              nodes: [],
              version: 1,
            },
          ]),
          { headers: { "content-type": "application/json" } },
        ),
    });
    const [machine] = await client.admin.machines();
    expect(machine?.hostObservation).toMatchObject({
      memoryPercent: 99,
      memoryPressurePercent: null,
      memoryPressureSource: null,
    });
  });
  it("uses the native host enrollment routes for invitation, progress and verification", async () => {
    const calls: string[] = [];
    const status = {
      id,
      stage: "waiting",
      expiresAt: "2026-12-09T12:00:00.000Z",
      bootstrapRunning: false,
      error: null,
      machineId: null,
      snapshot: null,
    };
    const base = "/v1/host-enrollments";
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: "test" },
      fetch: async (input, init): Promise<Response> => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        return Response.json(
          url.pathname === base
            ? {
                ...status,
                scripts: {
                  sh: `${url.origin}/enroll/register.sh`,
                  cmd: `${url.origin}/enroll/register.cmd`,
                },
              }
            : status,
        );
      },
    });
    const enrollment = client.admin.inventory;
    expect(await enrollment.startHostEnrollment({ id })).toMatchObject({
      id,
      scripts: { sh: "https://controller.test/enroll/register.sh" },
    });
    await expect(enrollment.hostEnrollment(id)).resolves.toEqual(status);
    await expect(
      enrollment.runHostEnrollment(id, {
        host: "192.0.2.10",
        username: "fixture",
        fingerprint: `SHA256:${"a".repeat(43)}`,
        authentication: { kind: "password", password: "fixture" },
      }),
    ).resolves.toEqual(status);
    await expect(enrollment.verifyHostEnrollment(id)).resolves.toEqual(status);
    expect(calls).toEqual([
      `POST ${base}`,
      `GET ${base}/${id}`,
      `POST ${base}/${id}/run`,
      `POST ${base}/${id}/verify`,
    ]);
  });
  it("uses the admin version, validation, alias, and cache receipt routes with shared response schemas", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: "test" },
      fetch: async (input, init) => {
        calls.push({ url: String(input), method: init?.method ?? "GET" });
        const body = String(input).includes("image-cache/operations/")
          ? {
              operationId: "00000000-0000-4000-8000-000000000009",
              nodeId: id,
              artifactId: "00000000-0000-4000-8000-000000000010",
              kind: "image-cache.pull",
              state: "planned",
              attemptCount: 0,
              nextCheckAtMs: 1,
              cache: null,
              diagnostic: null,
            }
          : [];
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await client.admin.imageVersions();
    await client.admin.validationHistory(id);
    await client.admin.imageAliases(id);
    await client.admin.cacheOperationReceipt(
      id,
      "00000000-0000-4000-8000-000000000009",
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://controller.test/v1/admin/image-versions",
      `https://controller.test/v1/admin/image-versions/${id}/validations`,
      `https://controller.test/v1/admin/images/${id}/aliases`,
      `https://controller.test/v1/nodes/${id}/image-cache/operations/00000000-0000-4000-8000-000000000009`,
    ]);
  });

  it("does not retry a publish CAS conflict", async () => {
    let calls = 0;
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: "test" },
      fetch: async () => {
        calls++;
        return new Response(
          JSON.stringify({
            error: {
              code: "entity_version_conflict",
              message: "changed",
              details: {},
              retryable: false,
              requestId: id,
            },
          }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        );
      },
    });
    await expect(
      client.admin.publish(id, 2, "publish-key"),
    ).rejects.toMatchObject<Partial<ComputeClientError>>({
      code: "entity_version_conflict",
      statusCode: 409,
      retryable: false,
    });
    expect(calls).toBe(1);
  });

  it("does not retry validation scheduling after an unknown network result", async () => {
    let calls = 0;
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: "test" },
      fetch: async () => {
        calls += 1;
        // The server may have committed before this connection failure reached the client.
        throw new TypeError("connection reset after commit");
      },
    });
    await expect(
      client.admin.scheduleValidation(
        id,
        {
          imageArtifactId: id,
          nodeId: id,
          networkProfileId: id,
          storage: [],
          resources: {
            request: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
            limit: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
            scratchEnforcement: "best_effort",
            isolation: "shared_kernel",
            accelerators: [],
          },
          deadlineSeconds: 900,
        },
        "validation-key",
      ),
    ).rejects.toMatchObject<Partial<ComputeClientError>>({
      code: "NETWORK_RESULT_UNKNOWN",
      retryable: true,
    });
    expect(calls).toBe(1);
  });
});

it("keeps system credential queries safe and never retries a lost rotation response", async () => {
  let calls = 0;
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (input) => {
      calls++;
      if (String(input).includes("rotate"))
        throw new TypeError("connection lost after response");
      expect(String(input)).toBe(
        "https://controller.test/v1/system/credentials?consumerId=consumer%2Fid",
      );
      return new Response("[]", {
        headers: { "content-type": "application/json" },
      });
    },
  });
  expect(await client.admin.credentials("consumer/id")).toEqual([]);
  await expect(
    client.admin.rotateCredential({
      consumerId: "consumer/id",
      credentialId: id,
    }),
  ).rejects.toBeDefined();
  expect(calls).toBe(2);
});
