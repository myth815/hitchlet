import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerImageCacheProvider } from "@hitchlet/provider-docker/cache";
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
    await provider.removePinned(operation);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain(
      "/docker/images/registry.example/library/tool%40sha256%3A",
    );
    expect(calls[1]).toContain("?force=false&noprune=true");
    expect(calls[0]).toContain("/docker/info");
    expect(calls[2]).toContain("/docker/info");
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
          return Response.json([{ Untagged: "sha256:old-tag" }]);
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
    await expect(provider.removePinned(operation)).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("?force=false&noprune=true");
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
        withRegistry: async (target, signal, use) => {
          expect(target).toEqual({
            ref: operation.artifactRef,
            digest,
            architecture: operation.architecture,
          });
          opened.push(signal);
          active = true;
          try {
            return await use(relayRef, registryAuth);
          } finally {
            active = false;
          }
        },
      },
    }));
    return { provider, opened, isOpen: () => active };
  }

  it("keeps reachable direct proof and pull on the canonical reference", async () => {
    const requests: DockerEngineRequest[] = [];
    const { provider, opened } = fixture((request) => {
      requests.push(request);
      return request.method === "GET"
        ? Response.json(proof)
        : new Response('{"status":"done"}\n');
    });
    const signal = new AbortController().signal;
    await provider.verifyRegistryManifest(operation);
    await provider.pullPinned(operation, signal);
    expect(requests).toHaveLength(2);
    expect(decodeURIComponent(requests[0]!.path)).toBe(
      "distribution/" + operation.artifactRef + "/json",
    );
    expect(decodeURIComponent(requests[1]!.path)).toBe(
      "images/create?fromImage=" + operation.artifactRef,
    );
    expect(requests[1]!.signal).toBe(signal);
    expect(opened).toEqual([]);
  });

  it("pulls through a definite Registry dial refusal and inspects and evicts the exact native alias after closure", async () => {
    let loaded = false;
    const removed: string[] = [];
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
      return loaded && path === "images/" + relayRef + "/json"
        ? Response.json({ ...image, RepoDigests: [relayRef] })
        : Response.json({ message: "no such image" }, { status: 404 });
    });
    const signal = new AbortController().signal;
    const { provider } = relay;
    await provider.verifyRegistryManifest(operation);
    await provider.pullPinned(operation, signal);
    expect(relay.opened).toHaveLength(2);
    expect(relay.opened[1]).toBe(signal);
    await expect(provider.inspectLocal(operation)).resolves.toMatchObject({
      presence: "present",
      imageId: image.Id,
      localRef: digest,
    });
    await provider.removePinned(operation);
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
    const { provider, opened } = fixture((request) => {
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
      });
    });
    await expect(provider.removePinned(operation)).rejects.toMatchObject({
      code: "artifact_verification_failed",
    });
    expect(opened).toEqual([]);
  });
});
