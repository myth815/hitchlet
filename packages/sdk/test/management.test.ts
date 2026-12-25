import { describe, expect, it, vi } from "vitest";
import { HitchletClient, ComputeClientError } from "../src/index.js";
import type { PreparedManagementRequest } from "../src/index.js";
const id = "00000000-0000-4000-8000-000000000001",
  ref = `secret:${"a".repeat(32)}`;
describe("D24 SDK management boundaries", () => {
  it("persists before send and explicitly replays the same safe body/key; a save failure sends nothing", async () => {
    let original: PreparedManagementRequest | undefined,
      lose = true;
    const calls: { body: unknown; key: string | null }[] = [];
    const source = new HitchletClient("https://controller.test", {
      fetch: async (_input, init) => {
        expect(original).toBeDefined();
        calls.push({
          body: JSON.parse(String(init?.body)),
          key: new Headers(init?.headers).get("Idempotency-Key"),
        });
        if (lose) {
          lose = false;
          throw new TypeError("unknown");
        }
        return Response.json({
          id,
          poolId: id,
          admission: "disabled",
          observedPower: "unknown",
          offline: false,
          capacity: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        });
      },
    });
    const client = source.withManagementPreparation((command) => {
      original = structuredClone(command);
    });
    await expect(
      client.admin.inventory.createMachine(
        {
          name: "original",
          hostOs: "linux",
          architecture: "arm64",
          capacity: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        },
        "original-key",
      ),
    ).rejects.toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
    await client.admin.resumeManagement(original!);
    expect(calls[1]).toEqual(calls[0]);
    const fetcher = vi.fn<typeof fetch>();
    const blocked = new HitchletClient("https://controller.test", {
      fetch: fetcher,
    }).withManagementPreparation(() => {
      throw new Error("quota storage full");
    });
    await expect(
      blocked.admin.inventory.createMachine(
        {
          name: "never sent",
          hostOs: "linux",
          architecture: "arm64",
          capacity: { cpuMillis: 1, memoryMiB: 1, scratchMiB: 0 },
        },
        "blocked-key",
      ),
    ).rejects.toMatchObject({ code: "PREPARED_MANAGEMENT_SAVE_FAILED" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("validates fixed-reference runtime configuration and sends quoted CAS once", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        nodeId: id,
        runtimeConfigured: true,
        admission: "disabled",
        version: 8,
      }),
    );
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
      auth: { kind: "cookie", csrfToken: "csrf" },
    });
    await client.admin.inventory.configureRuntime(
      id,
      {
        accessHost: "192.0.2.4",
        networkCidrBase: "172.28.0.0/16",
        userlandProxy: false,
        runtimeAgent: {
          id,
          baseUrl: "https://agent.test",
          tokenSecretRef: ref,
          caSecretRef: ref,
          clientCertSecretRef: ref,
          clientKeySecretRef: ref,
        },
        managementDenyRevisionId: id,
        managementDenyRules: [],
      },
      7,
      "stable-key",
    );
    const init = fetcher.mock.calls[0]![1]!,
      headers = new Headers(init.headers);
    expect(headers.get("If-Match")).toBe('"7"');
    expect(headers.get("Idempotency-Key")).toBe("stable-key");
    expect(headers.get("X-CSRF-Token")).toBe("csrf");
    expect(init.credentials).toBe("include");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("never automatically retries a creation or one-time credential after an unknown response", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new TypeError("lost response");
    });
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
    });
    await expect(
      client.admin.inventory.createMachine(
        {
          name: "machine",
          hostOs: "linux",
          architecture: "arm64",
          capacity: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        },
        "persisted-machine-key",
      ),
    ).rejects.toMatchObject({
      code: "NETWORK_RESULT_UNKNOWN",
      recovery: { idempotencyKey: "persisted-machine-key" },
    });
    await expect(
      client.admin.management.issueCredential(id, "one-time-key"),
    ).rejects.toBeInstanceOf(ComputeClientError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("validates SSE frames and preserves decimal cursors beyond JavaScript's integer precision", async () => {
    const event = {
      id: "9007199254740993",
      aggregateType: "ticket",
      aggregateId: id,
      aggregateVersion: 1,
      eventType: "ticket.queued",
      occurredAt: "2026-10-20T00:00:00.000Z",
      payload: { phase: "queued" },
    };
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  `: keepalive\n\nid: ${event.id}\nevent: ticket.queued\ndata: ${JSON.stringify(event)}\n\n`,
                ),
              );
              c.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    const client = new HitchletClient("https://controller.test", {
        fetch: fetcher,
        auth: { kind: "bearer", token: "hcl_fixture_token" },
      }),
      events: unknown[] = [];
    await client.watchEvents(
      "9007199254740992",
      new AbortController().signal,
      (e) => events.push(e),
    );
    expect(events).toEqual([event]);
    const headers = new Headers(fetcher.mock.calls[0]![1]!.headers);
    expect(headers.get("Last-Event-ID")).toBe("9007199254740992");
    expect(headers.get("Authorization")).toBe("Bearer hcl_fixture_token");
  });
});

describe("independent SDK module boundaries", () => {
  it("accepts additive response fields on artifact, profile, monitoring and remote clients", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === `/v1/admin/system-profiles/host/${id}`)
        return Response.json({
          available: true,
          enabled: false,
          intervalSeconds: 5,
          release: null,
          latestAtMs: null,
          processId: null,
          failure: null,
          extension: true,
        });
      if (pathname === `/v1/tickets/${id}/monitoring`)
        return Response.json({
          enabled: false,
          intervalSeconds: 5,
          retentionDays: 7,
          available: false,
          state: "off",
          latestAtMs: null,
          cpuLimitMillis: null,
          extension: true,
        });
      if (pathname === "/v1/admin/artifact-sources/registry/check")
        return Response.json({ origin: true, cache: null, extension: true });
      if (pathname === `/v1/tickets/${id}/remote-services`)
        return Response.json([
          { protocol: "ssh", state: "closed", issue: null, extension: true },
        ]);
      throw new Error(`Unexpected route ${pathname}`);
    });
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
    });
    await expect(client.systemProfiles.status("host", id)).resolves.toEqual({
      available: true,
      enabled: false,
      intervalSeconds: 5,
      release: null,
      latestAtMs: null,
      processId: null,
      failure: null,
    });
    await expect(client.leaseMonitoring.read(id)).resolves.toEqual({
      enabled: false,
      intervalSeconds: 5,
      retentionDays: 7,
      available: false,
      state: "off",
      latestAtMs: null,
      cpuLimitMillis: null,
    });
    await expect(client.artifactSources.check("registry")).resolves.toEqual({
      origin: true,
      cache: null,
    });
    await expect(client.remote.leaseServices(id)).resolves.toEqual([
      { protocol: "ssh", state: "closed", issue: null },
    ]);
  });

  it("maps invalid own requests to INVALID_REQUEST before sending", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
    });
    const captured: unknown[] = [];
    const capture = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        captured.push(error);
      }
    };
    await capture(() => client.admin.management.tickets({ limit: 0 }));
    await capture(() =>
      client.remote.open({
        kind: "device",
        id: "not-a-uuid",
        protocol: "ssh",
      }),
    );
    await capture(() =>
      client.systemProfiles.configure("engine", id, {
        enabled: true,
        intervalSeconds: 0,
      }),
    );
    await capture(() =>
      client.leaseMonitoring.configure(id, {
        enabled: true,
        intervalSeconds: 2,
        retentionDays: 7,
        unexpected: true,
      } as never),
    );
    await capture(() =>
      client.artifactSources.save("Invalid Id", {
        origin: "https://ghcr.io",
        version: 1,
      }),
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(captured).toHaveLength(5);
    for (const failure of captured) {
      expect(failure).toMatchObject({ code: "INVALID_REQUEST" });
      expect((failure as ComputeClientError).cause).toHaveProperty("issues");
    }
  });

  it("streams artifact upload metadata and bytes with quoted version and no retry", async () => {
    const input = {
      kind: "tool-pack" as const,
      repository: "samples/tools",
      tag: "v1",
      fileName: "tool.ext4",
      declaration: {
        name: "sample",
        version: "1.0.0",
        architecture: "arm64" as const,
        os: "linux" as const,
      },
    };
    const artifact = {
      sourceId: "registry",
      repository: "samples/tools",
      kind: "tool-pack",
      reference: "v1",
      digest: `sha256:${"a".repeat(64)}`,
      mediaType: "application/octet-stream",
      sizeBytes: 5,
    };
    const file = new Blob(["layer"]);
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.method).toBe("POST");
      expect(init?.body).toBe(file);
      return Response.json({ ...artifact, extension: true });
    });
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
    });
    await expect(
      client.artifactSources.publish("registry", input, file, 3),
    ).resolves.toEqual(artifact);
    expect(String(fetcher.mock.calls[0]![0])).toBe(
      "https://controller.test/v1/admin/artifact-sources/registry/publications",
    );
    const init = fetcher.mock.calls[0]![1]!;
    const headers = new Headers(init.headers);
    expect(headers.get("If-Match")).toBe('"3"');
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    expect(headers.get("Content-Type")).toBe("application/octet-stream");
    expect(
      JSON.parse(
        Buffer.from(
          headers.get("X-Hitchlet-Artifact") ?? "",
          "base64url",
        ).toString("utf8"),
      ),
    ).toEqual(input);

    const cancel = new AbortController();
    const stream = file.stream();
    const streamFetch = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.body).toBe(stream);
      expect(init?.signal).toBe(cancel.signal);
      expect(init).toMatchObject({ duplex: "half" });
      return Response.json(artifact);
    });
    await expect(
      new HitchletClient("https://controller.test", {
        fetch: streamFetch,
      }).artifactSources.publish("registry", input, stream, 3, cancel.signal),
    ).resolves.toEqual(artifact);
    const lost = vi.fn<typeof fetch>(async () => {
      throw new TypeError("lost upload response");
    });
    await expect(
      new HitchletClient("https://controller.test", {
        fetch: lost,
      }).artifactSources.publish("registry", input, file, 3),
    ).rejects.toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("routes remote target, session, service and desktop calls with validated bodies", async () => {
    const calls: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const route = `${init?.method} ${url.pathname}${url.search}`;
      calls.push(route);
      if (route.startsWith("DELETE /v1/remote/sessions/"))
        return new Response(null, { status: 204 });
      if (route.startsWith("DELETE /v1/admin/devices/"))
        return Response.json({
          protocol: null,
          setupProtocol: null,
          reason: "account_unavailable",
        });
      if (route.startsWith("GET /v1/admin/devices/"))
        return Response.json({ protocol: "vnc", setupProtocol: "vnc" });
      if (route.startsWith("POST /v1/admin/devices/"))
        return Response.json({ protocol: "vnc", state: "ready" });
      if (route.startsWith("PUT /v1/tickets/"))
        return Response.json([
          { protocol: "vnc", state: "ready", issue: null, extension: true },
        ]);
      if (route.startsWith("GET /v1/tickets/"))
        return Response.json([
          { protocol: "ssh", state: "closed", issue: null, extension: true },
        ]);
      if (route === "GET /v1/remote/targets")
        return Response.json([
          { kind: "device", id, name: "Studio", protocols: ["ssh"] },
        ]);
      if (route === "POST /v1/remote/sessions")
        return Response.json({ id, destination: "ssh://studio" });
      throw new Error(`Unexpected route ${route}`);
    });
    const client = new HitchletClient("https://controller.test", {
      fetch: fetcher,
      auth: { kind: "cookie", csrfToken: "csrf" },
    });
    await expect(client.remote.targets()).resolves.toEqual([
      { kind: "device", id, name: "Studio", protocols: ["ssh"] },
    ]);
    await expect(
      client.remote.open({ kind: "device", id, protocol: "ssh" }),
    ).resolves.toEqual({ id, destination: "ssh://studio" });
    await expect(client.remote.desktopConfiguration(id)).resolves.toEqual({
      protocol: "vnc",
      setupProtocol: "vnc",
    });
    await expect(client.remote.desktopProtocol(id)).resolves.toBe("vnc");
    await expect(client.remote.enableDesktop(id, "gnome")).resolves.toEqual({
      protocol: "vnc",
      state: "ready",
    });
    await expect(client.remote.disableDesktop(id, "gnome")).resolves.toEqual({
      protocol: null,
      setupProtocol: null,
      reason: "account_unavailable",
    });
    await expect(client.remote.leaseServices(id)).resolves.toEqual([
      { protocol: "ssh", state: "closed", issue: null },
    ]);
    await expect(
      client.remote.changeLeaseService(id, "vnc", true, "gnome"),
    ).resolves.toEqual([{ protocol: "vnc", state: "ready", issue: null }]);
    await expect(client.remote.close(id)).resolves.toBeUndefined();
    expect(calls).toEqual([
      "GET /v1/remote/targets",
      "POST /v1/remote/sessions",
      `GET /v1/admin/devices/${id}/remote-desktop`,
      `GET /v1/admin/devices/${id}/remote-desktop`,
      `POST /v1/admin/devices/${id}/remote-desktop`,
      `DELETE /v1/admin/devices/${id}/remote-desktop?desktop=gnome`,
      `GET /v1/tickets/${id}/remote-services`,
      `PUT /v1/tickets/${id}/remote-services`,
      `DELETE /v1/remote/sessions/${id}`,
    ]);
  });
});
