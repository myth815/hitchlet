import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerImageCacheProvider } from "@hitchlet/provider-docker/cache";
import type {
  DockerRegistryDirectReceipt,
  DockerRegistryOperation,
} from "@hitchlet/provider-docker";
import type { ClaimedImageCacheOperation } from "@hitchlet/images";
import type { DockerEngineRequest } from "../src/docker-transport.js";

const digest = `sha256:${"c".repeat(64)}`;
const operation: ClaimedImageCacheOperation = {
  operationId: "op-image-cache",
  nodeId: "node-image-cache",
  artifactId: "artifact-image-cache",
  kind: "image-cache.evict",
  ownerToken: "lease-token",
  version: 2,
  attemptCount: 1,
  controllerEpoch: 3,
  runtimeIdentityId: "runtime-id",
  nativeEngineId: "expected-engine",
  connectionRevisionId: "frozen-revision",
  endpointRef: "frozen-endpoint-ref",
  providerEndpointId: "8",
  secretVersionRef: "encrypted-version-reference",
  connectionConfig: {},
  artifactRef: `registry.example/library/tool@${digest}`,
  digest,
  architecture: "arm64",
  sizeMiB: null,
  deleteAttempted: false,
  deleteConfirmed: false,
  deleteImageId: null,
};
const pullOperation = { ...operation, kind: "image-cache.pull" } as const;

afterEach(() => vi.unstubAllGlobals());

describe("Docker image-cache adapter", () => {
  it.each([
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ])(
    "accepts a pinned single manifest without Platforms, retaining local platform checks: %s",
    async (mediaType) => {
      let architecture = "arm64";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo) => {
          const url = String(input);
          if (url.endsWith("/docker/info"))
            return Response.json({ ID: "expected-engine" });
          if (url.includes("/distribution/"))
            return Response.json({ Descriptor: { digest, mediaType } });
          return Response.json({
            Id: "sha256:local-image-id",
            RepoDigests: [operation.artifactRef],
            Architecture: architecture,
            Os: "linux",
            Size: 18 * 1024 * 1024,
          });
        }),
      );
      const provider = new DockerImageCacheProvider(async () => ({
        environmentId: "8",
        transport: {
          send: ({ path, method, body, headers }) =>
            fetch("http://docker.fixture/docker/" + path, {
              method,
              ...(body === undefined ? {} : { body: body as BodyInit }),
              headers,
            }),
        },
        engineId: "expected-engine",
      }));
      await expect(
        provider.verifyRegistryManifest(operation),
      ).resolves.toBeUndefined();
      await expect(provider.inspectLocal(operation)).resolves.toMatchObject({
        presence: "present",
        localRef: digest,
        architecture: "arm64",
        os: "linux",
      });
      architecture = "amd64";
      await expect(provider.inspectLocal(operation)).rejects.toMatchObject({
        code: "artifact_verification_failed",
      });
    },
  );

  it.each([
    {
      Descriptor: {
        digest,
        mediaType: "application/vnd.docker.distribution.manifest.list.v2+json",
      },
    },
    {
      Descriptor: {
        digest: `sha256:${"d".repeat(64)}`,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
      },
    },
    {
      Descriptor: {
        digest,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
      },
      Platforms: [{ os: "linux", architecture: "amd64" }],
    },
  ])(
    "rejects missing index platforms, mismatched digest or explicit wrong platform: %#",
    async (distribution) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo) =>
          String(input).endsWith("/docker/info")
            ? Response.json({ ID: "expected-engine" })
            : Response.json(distribution),
        ),
      );
      const provider = new DockerImageCacheProvider(async () => ({
        environmentId: "8",
        transport: {
          send: ({ path, method, body, headers }) =>
            fetch("http://docker.fixture/docker/" + path, {
              method,
              ...(body === undefined ? {} : { body: body as BodyInit }),
              headers,
            }),
        },
        engineId: "expected-engine",
      }));
      await expect(
        provider.verifyRegistryManifest(operation),
      ).rejects.toMatchObject({ code: "artifact_verification_failed" });
    },
  );

  it("requires the frozen engine identity and inspects exact digest, platform, and actual size", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/docker/info"))
          return Response.json({ ID: "expected-engine" });
        return Response.json({
          Id: "sha256:local-image-id",
          RepoDigests: [operation.artifactRef],
          Architecture: "arm64",
          Os: "linux",
          Size: 18 * 1024 * 1024,
        });
      }),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await expect(provider.inspectLocal(operation)).resolves.toEqual({
      presence: "present",
      localRef: digest,
      imageId: "sha256:local-image-id",
      sizeMiB: 18,
      architecture: "arm64",
      os: "linux",
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("/docker/info");
    expect(calls[1]).toContain("/docker/images/");
  });

  it.each([
    ["docker.io/library/tool", "tool", digest, true],
    ["docker.io/tool", "library/tool", digest, true],
    ["index.docker.io/library/tool", "tool", digest, true],
    ["docker.io/team/tool", "team/tool", digest, true],
    [
      "registry.example:5050/team/tool",
      "registry.example:5050/team/tool",
      digest,
      true,
    ],
    ["docker.io/library/tool", "docker.io/other/tool", digest, false],
    [
      "docker.io/library/tool",
      "registry-1.docker.io/library/tool",
      digest,
      false,
    ],
    ["docker.io/library/tool", "registry.example/library/tool", digest, false],
    [
      "registry.example:5050/team/tool",
      "registry.example:5051/team/tool",
      digest,
      false,
    ],
    ["docker.io/library/tool", "tool", `sha256:${"e".repeat(64)}`, false],
  ])(
    "compares the normalized repository and digest for %s and %s",
    async (requested, reported, reportedDigest, matches) => {
      const op = {
        ...pullOperation,
        artifactRef: requested + "@" + digest,
      };
      const provider = new DockerImageCacheProvider(async () => ({
        environmentId: op.providerEndpointId,
        engineId: op.nativeEngineId,
        transport: {
          send: async ({ path }) => {
            if (path === "info")
              return Response.json({ ID: op.nativeEngineId });
            expect(decodeURIComponent(path)).toBe(
              "images/" + op.artifactRef + "/json",
            );
            return Response.json({
              Id: "sha256:local-image-id",
              RepoDigests: [reported + "@" + reportedDigest],
              Architecture: op.architecture,
              Os: "linux",
              Size: 0,
            });
          },
        },
      }));
      const result = provider.inspectLocal(op);
      if (matches)
        await expect(result).resolves.toMatchObject({
          presence: "present",
          localRef: digest,
        });
      else
        await expect(result).rejects.toMatchObject({
          code: "artifact_verification_failed",
        });
    },
  );

  it("removes only the digest with force disabled and verifies engine identity again", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/docker/info"))
          return Response.json({ ID: "expected-engine" });
        if (init?.method === "DELETE")
          return new Response(null, { status: 204 });
        if (url.includes("/images/"))
          return Response.json({
            Id: "sha256:local-image-id",
            RepoDigests: [operation.artifactRef],
            RepoTags: null,
            Architecture: "arm64",
            Os: "linux",
          });
        throw new Error("unexpected request");
      }),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await provider.removePinned(operation, "sha256:local-image-id");
    expect(calls).toHaveLength(4);
    expect(calls[1]).toContain(
      "/docker/images/registry.example/library/tool%40sha256%3A",
    );
    expect(calls[2]).toContain("?force=false&noprune=true");
    expect(calls[0]).toContain("/docker/info");
    expect(calls[3]).toContain("/docker/info");
  });

  it("treats an unmanaged container in Docker's array inventory as an image reference", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/docker/info"))
          return Response.json({ ID: "expected-engine" });
        if (url.includes("/docker/containers/json?all=1")) {
          return Response.json([
            { Id: "unmanaged-container", ImageID: "sha256:unmanaged-image" },
            { Id: "tenant-container", ImageID: "sha256:target-image" },
          ]);
        }
        throw new Error("unexpected request");
      }),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await expect(
      provider.imageInUse(operation, "sha256:target-image"),
    ).resolves.toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("/docker/containers/json?all=1");
  });

  it("accepts a valid empty container array as unused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo) => {
        if (String(input).endsWith("/docker/info"))
          return Response.json({ ID: "expected-engine" });
        return Response.json([]);
      }),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await expect(
      provider.imageInUse(operation, "sha256:target-image"),
    ).resolves.toBe(false);
  });

  it.each([
    ["object", { Containers: [] }],
    ["container without ImageID", [{ Id: "incomplete-container" }]],
  ])(
    "rejects a %s response instead of treating it as an empty inventory",
    async (_label, inventory) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo) => {
          if (String(input).endsWith("/docker/info"))
            return Response.json({ ID: "expected-engine" });
          return Response.json(inventory);
        }),
      );
      const provider = new DockerImageCacheProvider(async () => ({
        environmentId: "8",
        transport: {
          send: ({ path, method, body, headers }) =>
            fetch("http://docker.fixture/docker/" + path, {
              method,
              ...(body === undefined ? {} : { body: body as BodyInit }),
              headers,
            }),
        },
        engineId: "expected-engine",
      }));
      await expect(
        provider.imageInUse(operation, "sha256:target-image"),
      ).rejects.toMatchObject({
        code: "provider_error",
      });
    },
  );

  it("accepts Docker's 200 array response for an exact digest removal", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/docker/info"))
          return Response.json({ ID: "expected-engine" });
        if (init?.method === "DELETE")
          return Response.json([{ Untagged: operation.artifactRef }]);
        if (url.includes("/images/"))
          return Response.json({
            Id: "sha256:local-image-id",
            RepoDigests: [operation.artifactRef],
            RepoTags: [
              operation.artifactRef,
              "registry.example/library/other:user",
            ],
            Architecture: "arm64",
            Os: "linux",
          });
        throw new Error("unexpected request");
      }),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await expect(
      provider.removePinned(operation, "sha256:local-image-id"),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(4);
    expect(calls[2]).toContain("?force=false&noprune=true");
  });

  it("rejects a different live engine before an image read", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo) => {
        calls.push(String(input));
        return Response.json({ ID: "other-engine" });
      }),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await expect(provider.inspectLocal(operation)).rejects.toMatchObject({
      code: "runtime_identity_mismatch",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/docker/info");
  });

  it("does not treat a Docker Engine info 404 as an absent image", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ message: "Not found" }, { status: 404 }),
      ),
    );
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: "8",
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "expected-engine",
    }));
    await expect(provider.inspectLocal(operation)).rejects.toMatchObject({
      code: "provider_error",
    });
  });
});

describe("Docker cache through an internal Registry", () => {
  const relayRef = "127.144.80.1:49951/hitchlet/fixture@" + digest;
  const registryAuth = { "X-Registry-Auth": "local-fixture" };
  const refused =
    'Get "https://registry.example/v2/": dial tcp 192.0.2.1:443: connect: connection refused';
  const proof = {
    Descriptor: {
      digest,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
    },
  };
  const image = {
    Id: "sha256:native-id",
    Architecture: "arm64",
    Os: "linux",
    Size: 1_048_576,
  };

  function fixture(
    send: (request: DockerEngineRequest) => Response | Promise<Response>,
    requiresRelay = false,
  ) {
    const opened: AbortSignal[] = [];
    const direct: DockerRegistryDirectReceipt[] = [];
    const scopes: (DockerRegistryOperation & { reason: string })[] = [];
    let active = false;
    const provider = new DockerImageCacheProvider(async () => ({
      environmentId: operation.providerEndpointId,
      engineId: operation.nativeEngineId,
      transport: {
        send: async (request) =>
          request.path === "info"
            ? Response.json({ ID: operation.nativeEngineId })
            : send(request),
      },
      imageRelay: {
        reference: () => relayRef,
        requiresRelay: () => requiresRelay,
        reportDirect: (receipt) => direct.push(receipt),
        withRegistry: async (target, signal, use, scope) => {
          expect(target).toEqual({
            ref: operation.artifactRef,
            digest,
            architecture: operation.architecture,
          });
          opened.push(signal);
          if (scope) scopes.push(scope);
          active = true;
          try {
            return await use(relayRef, registryAuth);
          } finally {
            active = false;
          }
        },
      },
    }));
    return { provider, opened, direct, scopes, isOpen: () => active };
  }

  it("keeps a cold direct pull on the original native request sequence", async () => {
    const requests: DockerEngineRequest[] = [];
    let pulled = false;
    const { provider, opened, direct } = fixture((request) => {
      requests.push(request);
      const path = decodeURIComponent(request.path);
      if (path.startsWith("distribution/")) return Response.json(proof);
      if (path.startsWith("images/create?")) {
        pulled = true;
        return new Response('{"status":"done"}\n');
      }
      expect(path).toBe("images/" + pullOperation.artifactRef + "/json");
      return pulled
        ? Response.json({ ...image, RepoDigests: [pullOperation.artifactRef] })
        : Response.json({ message: "no such image" }, { status: 404 });
    });
    const signal = new AbortController().signal;
    await expect(provider.inspectLocal(pullOperation)).resolves.toEqual({
      presence: "absent",
    });
    await provider.verifyRegistryManifest(pullOperation);
    await provider.pullPinned(pullOperation, signal);
    await expect(provider.inspectLocal(pullOperation)).resolves.toMatchObject({
      presence: "present",
      localRef: digest,
    });
    expect(
      requests.map(
        ({ method, path }) => method + " " + decodeURIComponent(path),
      ),
    ).toEqual([
      "GET images/" + pullOperation.artifactRef + "/json",
      "GET distribution/" + pullOperation.artifactRef + "/json",
      "POST images/create?fromImage=" + pullOperation.artifactRef,
      "GET images/" + pullOperation.artifactRef + "/json",
    ]);
    expect(requests[2]!.signal).toBe(signal);
    expect(opened).toEqual([]);
    expect(direct).toEqual(
      ["manifest", "pull"].map((stage) => ({
        operationId: pullOperation.operationId,
        stage,
        outcome: "completed",
        elapsedMs: expect.any(Number),
        fallback: false,
      })),
    );
  });

  it("pulls through a definite Registry dial refusal and inspects and evicts the exact native alias after closure", async () => {
    let loaded = false;
    const removed: string[] = [];
    const inspected: string[] = [];
    const relay = fixture((request) => {
      const path = decodeURIComponent(request.path);
      if (path.startsWith("distribution/")) {
        if (!path.includes(relayRef))
          return Response.json({ message: refused }, { status: 500 });
        expect(request.headers).toMatchObject(registryAuth);
        expect(relay.isOpen()).toBe(true);
        return Response.json(proof);
      }
      if (path.startsWith("images/create")) {
        if (!path.includes(relayRef)) {
          const message =
            'failed to resolve reference "' +
            operation.artifactRef +
            '": failed to do request: Head "https://registry.example/v2/library/tool/manifests/' +
            digest +
            '": dial tcp 192.0.2.1:443: connect: connection refused';
          return Response.json({ message }, { status: 500 });
        }
        expect(path).toBe("images/create?fromImage=" + relayRef);
        expect(request.headers).toEqual(registryAuth);
        expect(relay.isOpen()).toBe(true);
        loaded = true;
        return new Response('{"status":"done"}\n');
      }
      expect(relay.isOpen()).toBe(false);
      if (request.method === "DELETE") {
        removed.push(path);
        loaded = false;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/json")) inspected.push(path);
      return loaded && path === "images/" + relayRef + "/json"
        ? Response.json({
            ...image,
            RepoDigests: [relayRef],
            RepoTags: [relayRef],
          })
        : Response.json({ message: "no such image" }, { status: 404 });
    });
    const signal = new AbortController().signal;
    const { provider } = relay;
    await provider.verifyRegistryManifest(pullOperation);
    await provider.pullPinned(pullOperation, signal);
    expect(relay.opened).toHaveLength(2);
    expect(relay.opened[1]).toBe(signal);
    expect(relay.scopes).toEqual(
      ["manifest", "pull"].map((stage) => ({
        operationId: pullOperation.operationId,
        stage,
        reason: "registry_unreachable",
      })),
    );
    expect(relay.direct).toMatchObject([
      { stage: "manifest", outcome: "failed", fallback: true },
      { stage: "pull", outcome: "failed", fallback: true },
    ]);
    await expect(provider.inspectLocal(pullOperation)).resolves.toMatchObject({
      presence: "present",
      imageId: image.Id,
      localRef: digest,
    });
    expect(inspected.splice(0)).toEqual(["images/" + relayRef + "/json"]);
    await expect(
      provider.inspectLocal({ ...pullOperation, attemptCount: 2 }),
    ).resolves.toMatchObject({
      presence: "present",
      imageId: image.Id,
    });
    expect(inspected.splice(0)).toEqual([
      "images/" + pullOperation.artifactRef + "/json",
      "images/" + relayRef + "/json",
    ]);
    await provider.removePinned(operation, image.Id);
    expect(removed).toEqual([
      "images/" + relayRef + "?force=false&noprune=true",
    ]);
    await expect(provider.inspectLocal(operation)).resolves.toEqual({
      presence: "absent",
    });
    expect(relay.opened).toHaveLength(2);
  });

  it("falls back on the exact daemon DNS failure for the configured registry", async () => {
    const { provider, opened } = fixture((request) => {
      if (decodeURIComponent(request.path).includes(relayRef))
        return Response.json(proof);
      return Response.json(
        {
          message:
            'Get "https://registry.example/v2/": dial tcp: lookup registry.example on 127.0.0.53:53: no such host',
        },
        { status: 500 },
      );
    });
    await provider.verifyRegistryManifest(operation);
    expect(opened).toHaveLength(1);
  });

  it("selects the Relay immediately for source credentials held by the Controller", async () => {
    const requests: DockerEngineRequest[] = [];
    const { provider, opened, scopes, direct } = fixture((request) => {
      requests.push(request);
      return Response.json(proof);
    }, true);
    await provider.verifyRegistryManifest(operation);
    expect(opened).toHaveLength(1);
    expect(requests).toHaveLength(1);
    expect(decodeURIComponent(requests[0]!.path)).toBe(
      "distribution/" + relayRef + "/json",
    );
    expect(requests[0]!.headers).toMatchObject(registryAuth);
    expect(direct).toEqual([]);
    expect(scopes).toEqual([
      {
        operationId: operation.operationId,
        stage: "manifest",
        reason: "controller_credentials",
      },
    ]);
  });

  it.each([
    [401, refused],
    [403, "requested access to the resource is denied"],
    [404, "manifest unknown: manifest unknown"],
    [
      500,
      "unexpected status from HEAD request to https://registry.example/v2/library/tool/manifests/" +
        digest +
        ": 401 Unauthorized",
    ],
    [500, refused.replace("registry.example", "mirror.example")],
    [
      500,
      'Get "https://registry.example/v2/": tls: failed to verify certificate: x509: certificate signed by unknown authority',
    ],
  ])(
    "does not retry rejected Registry evidence (%s)",
    async (status, message) => {
      const { provider, opened } = fixture(() =>
        Response.json({ message }, { status }),
      );
      await expect(
        provider.verifyRegistryManifest(operation),
      ).rejects.toMatchObject({ code: "provider_error" });
      expect(opened).toEqual([]);
    },
  );

  it("does not switch routes after a Docker control connection loses the pull result", async () => {
    const { provider, opened } = fixture(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error(refused));
            },
          }),
        ),
    );
    await expect(
      provider.pullPinned(operation, new AbortController().signal),
    ).rejects.toMatchObject({ code: "engine_unavailable" });
    expect(opened).toEqual([]);
  });

  it("does not remove aliases when their native identities disagree", async () => {
    const { provider, opened } = fixture((request) => {
      expect(request.method).toBe("GET");
      const ref = decodeURIComponent(request.path).includes(relayRef)
        ? relayRef
        : operation.artifactRef;
      return Response.json({
        ...image,
        Id: ref === relayRef ? "sha256:another-native-id" : image.Id,
        RepoDigests: [ref],
        RepoTags: [ref],
      });
    });
    await expect(
      provider.removePinned(operation, image.Id),
    ).rejects.toMatchObject({
      code: "artifact_verification_failed",
    });
    expect(opened).toEqual([]);
  });
});

describe("Docker image eviction protects actual repository names", () => {
  const imageId = "sha256:native-image";
  const relayRef = "127.144.80.1:49951/hitchlet/cache@" + digest;

  function fixture(refNames: ReadonlyMap<string, string[]>, withRelay = false) {
    const removed: string[] = [];
    const provider = new DockerImageCacheProvider(async () => ({
      engineId: operation.nativeEngineId,
      environmentId: operation.providerEndpointId,
      ...(withRelay
        ? {
            imageRelay: {
              reference: () => relayRef,
              withRegistry: () =>
                Promise.reject(new Error("Eviction must not open Relay")),
            },
          }
        : {}),
      transport: {
        send: async (request) => {
          if (request.path === "info")
            return Response.json({ ID: operation.nativeEngineId });
          const path = decodeURIComponent(request.path);
          if (request.method === "DELETE") {
            removed.push(path);
            return new Response(null, { status: 204 });
          }
          const ref = path.slice("images/".length, -"/json".length);
          const names = refNames.get(ref);
          if (names === undefined)
            return Response.json({ message: "no such image" }, { status: 404 });
          return Response.json({
            Id: imageId,
            RepoDigests: [ref],
            RepoTags: names,
            Os: "linux",
            Architecture: operation.architecture,
          });
        },
      },
    }));
    return { provider, removed };
  }

  it.each([
    [
      operation.artifactRef,
      [operation.artifactRef, "registry.example/library/tool:user"],
    ],
    [operation.artifactRef, ["registry.example/library/tool:user"]],
    [operation.artifactRef, ["registry.example/library/tool:user@" + digest]],
    ["docker.io/library/tool@" + digest, ["tool@" + digest, "tool:user"]],
  ])(
    "leaves an external same-repository name intact for %s",
    async (ref, names) => {
      const { provider, removed } = fixture(new Map([[ref, names]]));
      await expect(
        provider.removePinned({ ...operation, artifactRef: ref }, imageId),
      ).resolves.toBe("image_in_use");
      expect(removed).toEqual([]);
    },
  );

  it("removes the owned Relay name with unrelated origin tags for the same image", async () => {
    const { provider, removed } = fixture(
      new Map([
        [relayRef, [relayRef, "registry.example/library/elsewhere:user"]],
      ]),
      true,
    );
    await expect(
      provider.removePinned(operation, imageId),
    ).resolves.toBeUndefined();
    expect(removed).toEqual([
      "images/" + relayRef + "?force=false&noprune=true",
    ]);
  });

  it("treats an external name in a candidate Relay repository as a blocker before deleting either name", async () => {
    const { provider, removed } = fixture(
      new Map([
        [operation.artifactRef, [operation.artifactRef, relayRef]],
        [
          relayRef,
          [operation.artifactRef, relayRef, relayRef.split("@")[0]! + ":user"],
        ],
      ]),
      true,
    );
    await expect(provider.removePinned(operation, imageId)).resolves.toBe(
      "image_in_use",
    );
    expect(removed).toEqual([]);
  });

  it("confirms fresh absence of both names without issuing an unwitnessed native delete", async () => {
    const { provider, removed } = fixture(new Map(), true);
    await expect(
      provider.removePinned(
        {
          ...operation,
          deleteAttempted: true,
          deleteImageId: imageId,
        },
        imageId,
      ),
    ).resolves.toBeUndefined();
    expect(removed).toEqual([]);
  });
});
