import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type WebSocket from "ws";
import {
  RegistryArchiveTransfer,
  RegistryUploadTasks,
} from "../src/bootstrap/providers/runtime/registry-upload-tasks.js";
import {
  DeviceNativeArchiveSource,
  dockerBlankWorkspaceParentSelection,
  dockerImageArchiveSelection,
  dockerWorkspaceArchiveSelection,
  verifiedDockerBlankWorkspaceParent,
} from "../src/bootstrap/providers/runtime/device-native-archive-source.js";
import type { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { setupDeviceService } from "./fixtures/device-service.js";

const archiveRepository = "/v2/hitchlet/archives";
const registryCredential = { username: "controller", password: "fixture" };

function sha256(bytes: Buffer) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

async function archiveRegistry() {
  const uploads = new Map<string, Buffer>();
  const blobs = new Map<string, Buffer>();
  const patches: number[] = [];
  const deleted: string[] = [];
  const methods: string[] = [];
  const faults = { patch: false, finish: false };
  const server = createHttpServer((request, response) => {
    void serve().catch(() => response.writeHead(500).end());
    async function serve() {
      const method = request.method ?? "";
      methods.push(method);
      if (
        request.headers.authorization !==
        "Basic " + Buffer.from("controller:fixture").toString("base64")
      ) {
        response
          .writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' })
          .end();
        return;
      }
      const target = new URL(request.url ?? "", "http://registry.test");
      if (method === "HEAD") {
        const digest = target.pathname.slice(
          `${archiveRepository}/blobs/`.length,
        );
        const blob = blobs.get(digest);
        if (!blob) response.writeHead(404).end();
        else
          response
            .writeHead(200, {
              "Content-Length": blob.length,
              "Docker-Content-Digest": digest,
            })
            .end();
        return;
      }
      const root = `${archiveRepository}/blobs/uploads/`;
      const reply = (status: number, path: string, offset: number) =>
        response
          .writeHead(status, {
            Location: `${path}?state=${offset}`,
            Range: `0-${Math.max(0, offset - 1)}`,
          })
          .end();
      if (method === "POST" && target.pathname === root) {
        const path = root + randomUUID();
        uploads.set(path, Buffer.alloc(0));
        reply(202, path, 0);
        return;
      }
      const current = uploads.get(target.pathname);
      if (!current) return response.writeHead(404).end();
      if (method === "GET") return reply(204, target.pathname, current.length);
      if (target.searchParams.get("state") !== String(current.length))
        return response.writeHead(416).end();
      if (method === "DELETE") {
        uploads.delete(target.pathname);
        deleted.push(target.pathname);
        return response.writeHead(204).end();
      }
      if (method === "PUT") {
        const digest = target.searchParams.get("digest");
        if (digest !== sha256(current)) return response.writeHead(400).end();
        blobs.set(digest, current);
        uploads.delete(target.pathname);
        if (faults.finish) {
          faults.finish = false;
          return request.socket.destroy();
        }
        return response
          .writeHead(201, { "Docker-Content-Digest": digest })
          .end();
      }
      if (method !== "PATCH") return response.writeHead(405).end();
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part);
      const chunk = Buffer.concat(parts);
      if (
        request.headers["content-range"] !==
        `${current.length}-${current.length + chunk.length - 1}`
      )
        return response.writeHead(416).end();
      patches.push(current.length);
      if (faults.patch) {
        faults.patch = false;
        uploads.set(
          target.pathname,
          Buffer.concat([current, chunk.subarray(0, 3)]),
        );
        return request.socket.destroy();
      }
      const combined = Buffer.concat([current, chunk]);
      uploads.set(target.pathname, combined);
      return reply(202, target.pathname, combined.length);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No fixture Registry");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    blobs,
    patches,
    deleted,
    faults,
    methods,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

type ArchiveDescription = { taskId: string; digest: string; bytes: number };

function archiveReply(socket: WebSocket, signal: AbortSignal) {
  return once(socket, "message", { signal }).then(([reply, binary]) => {
    expect(binary).toBe(true);
    return JSON.parse(String(reply));
  });
}

function beginArchive(
  socket: WebSocket,
  description: ArchiveDescription,
  signal: AbortSignal,
) {
  const { taskId, digest, bytes } = description;
  const body = Buffer.from(JSON.stringify({ taskId, digest, bytes }));
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length);
  const reply = archiveReply(socket, signal);
  socket.send(length.subarray(0, 1));
  socket.send(Buffer.concat([length.subarray(1), body]));
  return reply;
}

function sendArchiveChunk(
  socket: WebSocket,
  offset: number,
  chunk: Buffer,
  length = chunk.length,
) {
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE(BigInt(offset));
  header.writeUInt32BE(length, 8);
  socket.send(header);
  for (let at = 0; at < chunk.length; at += 64 * 1024)
    socket.send(chunk.subarray(at, at + 64 * 1024));
}

it.each([false, true])(
  "prefers the verified direct native reader and handles short readback (%s)",
  async (short) => {
    const device = await setupDeviceService(false);
    const registry = await archiveRegistry();
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-archive-reader-"));
    const signal = AbortSignal.timeout(10_000);
    const bytes = Buffer.from("a real filesystem archive extent");
    const path = join(directory, "sealed-layer");
    const part = {
      source: "delta" as const,
      digest: sha256(bytes),
      sizeBytes: bytes.length,
    };
    await writeFile(path, short ? bytes.subarray(0, -1) : bytes, {
      mode: 0o400,
    });
    let opened = 0;
    let closed = 0;
    let relayed = 0;
    const transfer = new RegistryArchiveTransfer(device.relay, {
      async resolveSource(operationId, sourceRef) {
        return {
          enrollmentId: device.enrollment,
          signal,
          async describe() {
            return { operationId, sourceRef, objects: [part], manifests: [] };
          },
          upload() {
            relayed++;
            throw Error("unexpected relay");
          },
          async openDirect() {
            opened++;
            const file = await open(path, "r");
            return {
              async read(offset, length, signal) {
                signal.throwIfAborted();
                const buffer = Buffer.alloc(length);
                const { bytesRead } = await file.read(
                  buffer,
                  0,
                  length,
                  offset,
                );
                return buffer.subarray(0, bytesRead);
              },
              async close() {
                closed++;
                await file.close();
              },
            };
          },
        };
      },
      async resolveTarget() {
        return {
          origin: registry.origin,
          repository: "hitchlet/archives",
          credential: registryCredential,
        };
      },
    });
    try {
      const job = transfer.transferObjects(
        "archive-operation",
        "native-source",
        "target",
        [part],
      );
      if (short) {
        await expect(job).rejects.toThrow("artifact_invalid");
        expect(registry.blobs.size).toBe(0);
        expect(registry.deleted).toHaveLength(1);
      } else {
        await expect(job).resolves.toBeUndefined();
        expect(registry.blobs.get(part.digest)).toEqual(bytes);
      }
      expect([opened, closed, relayed]).toEqual([1, 1, 0]);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await device.close();
      await registry.close();
    }
  },
  15_000,
);

it("accepts only a complete description for the selected device replica", async () => {
  const signal = AbortSignal.timeout(5000);
  const selection = {
    operationId: "archive-operation",
    sourceRef: "protected-source",
    replica: {
      ownerId: "consumer-one",
      versionId: "version",
      replicaId: "replica",
      stopPointId: "stopped",
      evidenceId: "verified",
      source: "delta" as const,
    },
  };
  const manifest = {
    source: "delta" as const,
    digest: sha256(Buffer.from("native-manifest")),
    sizeBytes: 15,
  };
  const manifests = [
    {
      object: manifest,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
    },
  ];
  let reported: unknown = {
    status: "described",
    request: selection,
    description: { manifest, objects: [manifest], manifests },
  };
  let state: ReturnType<DeviceChannels["commandState"]> = "ready";
  let management = new AbortController();
  let calls = 0;
  const channel: Pick<
    DeviceChannels,
    "call" | "commandState" | "currentSession"
  > = {
    commandState() {
      return state;
    },
    currentSession(enrollmentId) {
      expect(enrollmentId).toBe("enrolled-device");
      return management.signal;
    },
    async call(enrollmentId, command, lifetime, options) {
      calls++;
      expect(enrollmentId).toBe("enrolled-device");
      expect(command("request")).toEqual({
        type: "archive.describe",
        id: "request",
      });
      expect(lifetime.aborted).toBe(false);
      expect(options.request).toEqual({ request: selection });
      return options.decode(reported);
    },
  };
  const source = () =>
    new DeviceNativeArchiveSource(
      channel,
      "enrolled-device",
      signal,
      selection,
    );
  await expect(source().describe()).resolves.toEqual({
    operationId: selection.operationId,
    sourceRef: selection.sourceRef,
    manifest,
    objects: [manifest],
    manifests,
  });
  reported = {
    status: "described",
    request: {
      ...selection,
      replica: { ...selection.replica, ownerId: "other" },
    },
    description: { manifest, objects: [manifest], manifests },
  };
  await expect(source().describe()).rejects.toThrow("unconfirmed");
  reported = {
    status: "described",
    request: selection,
    description: {
      manifest,
      objects: [{ ...manifest, source: "snapshot" }],
      manifests,
    },
  };
  await expect(source().describe()).rejects.toThrow("incomplete");
  for (const status of ["pending", "unsupported"]) {
    reported = { status };
    await expect(source().describe()).rejects.toMatchObject({ status });
  }
  state = "driver_unavailable";
  await expect(source().describe()).rejects.toMatchObject({
    status: "unsupported",
  });
  state = "offline";
  await expect(source().describe()).rejects.toMatchObject({
    status: "pending",
  });
  state = "ready";
  reported = {
    status: "described",
    request: selection,
    description: { manifest, objects: [manifest], manifests },
  };
  const recovered = source();
  const beforeRecovery = calls;
  await recovered.describe();
  await recovered.describe();
  expect(calls).toBe(beforeRecovery + 1);
  management.abort();
  await expect(recovered.describe()).rejects.toMatchObject({
    status: "pending",
  });
  management = new AbortController();
  await recovered.describe();
  expect(calls).toBe(beforeRecovery + 2);
});

it("binds the Docker source to the original confirmed Storage save and enrolled Engine", () => {
  const archive = {
    operationId: "archive",
    sourceRef: "selected-source",
    ownerId: "consumer",
  };
  const fence = {
    operationId: "save",
    ticketId: "ticket",
    leaseId: "lease",
    allocationId: "allocation",
    generation: 1,
    controlVersion: 4,
  };
  const binding = {
    engineId: "native-engine",
    nodeId: "node",
    nativeRuntimeNamespaceId: "namespace",
    installationId: "install",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
  };
  const imageId = sha256(Buffer.from("native Docker config"));
  const readback = {
    ownerId: archive.ownerId,
    replicaRow: {
      id: "protected-replica",
      version_id: "system-version",
      location_ref: `docker-image:${imageId}`,
    },
    version: {
      kind: "system" as const,
      versionId: "system-version",
      logicalBytes: 8192,
      parentVersionIds: ["parent-version"],
    },
    replica: {
      replicaId: "protected-replica",
      evidenceId: "capture-evidence",
      locationRef: `docker-image:${imageId}`,
      retainedBytes: 2048,
      releaseAuthority: {
        backendKind: "docker",
        nodeId: binding.nodeId,
        nativeRuntimeNamespaceId: binding.nativeRuntimeNamespaceId,
        identity: {
          installationId: binding.installationId,
          runtimeIdentityId: binding.runtimeIdentityId,
          connectionRevisionId: binding.connectionRevisionId,
          allocationId: fence.allocationId,
          generation: fence.generation,
          controlVersion: 6,
          operationId: "provision",
          purpose: "tenant",
        },
        saveFence: fence,
      },
    },
    save: {
      ownerId: archive.ownerId,
      id: fence.operationId,
      plan: { fence },
      receipt: {
        operationId: fence.operationId,
        stopPointId: "stopped",
        system: { versionId: "system-version" },
      },
      returnConfirmation: {
        saveOperationId: fence.operationId,
        stopPointId: "stopped",
        releasedAtMs: 1,
      },
    },
  };
  const select = () => dockerImageArchiveSelection(archive, readback, binding);
  expect(select()).toMatchObject({
    replica: {
      ownerId: archive.ownerId,
      stopPointId: "stopped",
      source: "delta",
    },
    dockerImage: {
      imageId,
      imageBytes: 8192,
      parentVersionIds: ["parent-version"],
      releaseAuthority: { saveFence: fence, identity: { controlVersion: 6 } },
    },
  });
  expect(JSON.stringify(select())).not.toContain("docker-image:");
  expect(() =>
    dockerImageArchiveSelection(
      { ...archive, ownerId: "other-owner" },
      readback,
      binding,
    ),
  ).toThrow("owner");
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      {
        ...readback,
        replicaRow: { ...readback.replicaRow, version_id: "other-version" },
      },
      binding,
    ),
  ).toThrow("selected Storage replica");
  expect(() =>
    dockerImageArchiveSelection(archive, readback, {
      ...binding,
      connectionRevisionId: "wrong-revision",
    }),
  ).toThrow("confirmed save");
  const releaseAuthority = readback.replica.releaseAuthority;
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      {
        ...readback,
        replica: {
          ...readback.replica,
          releaseAuthority: {
            ...releaseAuthority,
            identity: {
              ...releaseAuthority.identity,
              controlVersion: fence.controlVersion - 1,
            },
          },
        },
      },
      binding,
    ),
  ).toThrow("confirmed save");
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      {
        ...readback,
        replica: {
          ...readback.replica,
          releaseAuthority: {
            ...releaseAuthority,
            saveFence: { ...fence, controlVersion: fence.controlVersion + 1 },
          },
        },
      },
      binding,
    ),
  ).toThrow("confirmed save");
  const { returnConfirmation, ...unconfirmed } = readback.save;
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      { ...readback, save: unconfirmed },
      binding,
    ),
  ).toThrow("pending");
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      {
        ...readback,
        save: {
          ...unconfirmed,
          returnConfirmation: {
            ...returnConfirmation,
            saveOperationId: "cleanup",
          },
        },
      },
      binding,
    ),
  ).toThrow("confirmed save");
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      {
        ...readback,
        replicaRow: {
          ...readback.replicaRow,
          location_ref: "docker-image:/private/data",
        },
        replica: {
          ...readback.replica,
          locationRef: "docker-image:/private/data",
        },
      },
      binding,
    ),
  ).toThrow();
  expect(() =>
    dockerImageArchiveSelection(
      archive,
      { ...readback, version: { ...readback.version, kind: "workspace" } },
      binding,
    ),
  ).toThrow("unsupported");

  const workspaceLocation = "docker-overlay:/registered/replicas/slot/upper";
  const workspace = {
    ...readback,
    version: {
      kind: "workspace" as const,
      versionId: "workspace-version",
      logicalBytes: 3072,
      slotId: "workspace-slot",
      parentVersionIds: ["parent-version"],
    },
    replicaRow: {
      ...readback.replicaRow,
      version_id: "workspace-version",
      location_ref: workspaceLocation,
    },
    replica: { ...readback.replica, locationRef: workspaceLocation },
    save: {
      ...readback.save,
      receipt: {
        ...readback.save.receipt,
        system: null,
        workspaces: [
          { slotId: "workspace-slot", versionId: "workspace-version" },
        ],
      },
    },
  };
  const root = {
    digest: sha256(Buffer.from("retained parent")),
    source: "delta" as const,
    sizeBytes: 15,
  };
  const parent = {
    versionId: "parent-version",
    ownerId: archive.ownerId,
    slotId: "workspace-slot",
    targetRef: "verified-target",
    closure: {
      root,
      objects: [root],
      operationId: "retained",
      replicaId: "parent-replica",
      verifiedAtMs: 1,
    },
  };
  const selected = dockerWorkspaceArchiveSelection(
    archive,
    workspace,
    binding,
    parent,
  );
  expect(selected).toMatchObject({
    selection: {
      replica: { source: "delta", versionId: workspace.version.versionId },
      dockerWorkspace: {
        parentRoot: root,
        parentVersionId: parent.versionId,
        locationDigest: sha256(Buffer.from(workspaceLocation)),
      },
    },
    retainedParent: { root, targetRef: parent.targetRef },
  });
  expect(JSON.stringify(selected.selection)).not.toContain("/registered");
  expect(() =>
    dockerWorkspaceArchiveSelection(archive, workspace, binding, {
      ...parent,
      slotId: "another-slot",
    }),
  ).toThrow("lineage");
  expect(() =>
    dockerWorkspaceArchiveSelection(archive, workspace, binding, undefined),
  ).toThrow("pending");
  expect(() =>
    dockerWorkspaceArchiveSelection(archive, workspace, binding, {
      ...parent,
      closure: { ...parent.closure, root: { ...root, source: "snapshot" } },
    }),
  ).toThrow("lineage");

  const seed = {
    ownerId: archive.ownerId,
    version: {
      ...workspace.version,
      versionId: parent.versionId,
      logicalBytes: 0,
      parentVersionIds: [],
    },
    replicaRow: {
      id: "blank-seed",
      version_id: parent.versionId,
      location_ref: "blank:workspace",
    },
  };
  const selectSeed = (registered: typeof seed | undefined) =>
    dockerBlankWorkspaceParentSelection(
      archive,
      workspace,
      binding,
      registered,
    );
  expect(() => selectSeed(undefined)).toThrow("pending");
  expect(() => selectSeed({ ...seed, ownerId: "other-owner" })).toThrow(
    "lineage",
  );
  expect(() =>
    selectSeed({
      ...seed,
      version: { ...seed.version, parentVersionIds: ["older"] },
    }),
  ).toThrow("lineage");
  const seedSelection = selectSeed(seed);
  expect(seedSelection).toMatchObject({
    sourceRef: seed.replicaRow.id,
    replica: {
      versionId: parent.versionId,
      ownerId: archive.ownerId,
      source: "artifact",
    },
    dockerBlankWorkspace: { child: { replicaId: workspace.replicaRow.id } },
  });
  const rootRef = { ...root, source: "artifact" as const };
  const member = {
    ...rootRef,
    digest: sha256(Buffer.from("seed lower bytes")),
  };
  const plan = {
    operationId: archive.operationId,
    sourceRef: seed.replicaRow.id,
    manifest: rootRef,
    objects: [member, rootRef],
    manifests: [
      {
        object: rootRef,
        mediaType: "application/vnd.oci.image.manifest.v1+json" as const,
      },
    ],
  };
  const target = {
    targetRef: parent.targetRef,
    replicaId: "archive-seed-replica",
  };
  const proof = {
    ...parent.closure,
    operationId: archive.operationId,
    replicaId: target.replicaId,
    root: rootRef,
    objects: [member],
  };
  const verified = verifiedDockerBlankWorkspaceParent(
    seedSelection,
    plan,
    target,
    proof,
  );
  expect(
    dockerWorkspaceArchiveSelection(archive, workspace, binding, verified)
      .retainedParent.root,
  ).toEqual(rootRef);
  expect(() =>
    verifiedDockerBlankWorkspaceParent(seedSelection, plan, target, {
      ...proof,
      objects: [],
    }),
  ).toThrow("closure");
  expect(() =>
    dockerWorkspaceArchiveSelection(archive, workspace, binding, {
      ...verified,
      ownerId: "other-owner",
    }),
  ).toThrow("lineage");
});

it("rejects inconsistent manifest pin readback before publishing or uploading a blob", async () => {
  const device = await setupDeviceService(false);
  const signal = AbortSignal.timeout(5000);
  const body = Buffer.from('{"schemaVersion":2}');
  const digest = sha256(body);
  const pinTag = "archive-fixture-" + digest.slice(7);
  const mediaType = "application/vnd.oci.image.manifest.v1+json";
  const methods: string[] = [];
  let released = false;
  const tasks = new RegistryUploadTasks(
    device.relay,
    {
      origin: "http://127.0.0.1:4567",
      repository: "fixture/archive",
    },
    async (input, request) => {
      expect(new URL(String(input)).pathname).toBe(
        `/v2/fixture/archive/manifests/${pinTag}`,
      );
      methods.push(request?.method ?? "");
      return new Response('{"schemaVersion":3}', {
        status: 200,
        headers: { "Content-Type": mediaType, "Docker-Content-Digest": digest },
      });
    },
  );
  try {
    await expect(
      tasks.withReader(
        { digest, bytes: body.length },
        {
          async read() {
            throw new Error("unexpected native read");
          },
          async close() {
            released = true;
          },
        },
        signal,
        { mediaType, pinTag },
      ),
    ).rejects.toThrow("artifact_invalid");
    expect(methods).toEqual(["GET"]);
    expect(released).toBe(true);
  } finally {
    await device.close();
  }
});

it("transfers Storage's exact objects through their selected Registry sources", async () => {
  const device = await setupDeviceService(false);
  const registry = await archiveRegistry();
  const signal = AbortSignal.timeout(5000);
  const operationId = randomUUID();
  const sourceRef = randomUUID();
  const targetRef = randomUUID();
  const delta = Buffer.from("archived delta");
  const snapshot = Buffer.from("archived snapshot");
  const objects = [
    { source: "delta", digest: sha256(delta), sizeBytes: delta.length },
    {
      source: "snapshot",
      digest: sha256(snapshot),
      sizeBytes: snapshot.length,
    },
  ] as const;
  const selected: string[] = [];
  const transfer = new RegistryArchiveTransfer(device.relay, {
    async resolveSource(operation, source) {
      expect([operation, source]).toEqual([operationId, sourceRef]);
      return {
        enrollmentId: device.enrollment,
        signal,
        async describe() {
          return { operationId, sourceRef, objects, manifests: [] };
        },
        upload: (object, bind) =>
          bind(async (grant) => {
            expect(grant).toMatchObject({
              taskId: operationId,
              digest: object.digest,
              bytes: object.sizeBytes,
            });
            const socket = await device.open(grant.serviceId);
            expect(await beginArchive(socket, grant, signal)).toEqual({
              state: "ready",
              offset: 0,
            });
            const chunk = archiveReply(socket, signal);
            sendArchiveChunk(
              socket,
              0,
              object.source === "delta" ? delta : snapshot,
            );
            expect(await chunk).toEqual({
              state: "ready",
              offset: object.sizeBytes,
            });
            const completion = archiveReply(socket, signal);
            sendArchiveChunk(socket, object.sizeBytes, Buffer.alloc(0));
            expect(await completion).toEqual({
              state: "stored",
              offset: object.sizeBytes,
            });
          }),
      };
    },
    async resolveTarget(target, source) {
      expect(target).toBe(targetRef);
      selected.push(source);
      return {
        origin: registry.origin,
        repository: "hitchlet/archives",
        credential: registryCredential,
      };
    },
  });
  try {
    await expect(
      transfer.transferObjects(
        operationId,
        sourceRef,
        targetRef,
        objects.slice(1),
      ),
    ).rejects.toThrow("authorized closure");
    expect(registry.methods).toEqual([]);
    await expect(
      transfer.transferObjects(operationId, sourceRef, targetRef, objects),
    ).resolves.toBeUndefined();
    expect(selected).toEqual(["delta", "snapshot"]);
    expect(registry.blobs.get(objects[0].digest)).toEqual(delta);
    expect(registry.blobs.get(objects[1].digest)).toEqual(snapshot);
  } finally {
    await device.close();
    await registry.close();
  }
});

it.each([false, true])(
  "uploads a private archive with only management access (controller dials=%s)",
  async (controllerDials) => {
    const device = await setupDeviceService(controllerDials);
    const registry = await archiveRegistry();
    const signal = AbortSignal.timeout(10_000);
    const data = Buffer.alloc(160 * 1024, "archived disk bytes");
    const task = {
      enrollmentId: device.enrollment,
      taskId: randomUUID(),
      digest: sha256(data),
      bytes: data.length,
    };
    const archive = new RegistryUploadTasks(device.relay, {
      origin: registry.origin,
      repository: "hitchlet/archives",
      credential: registryCredential,
    });
    registry.faults.patch = true;
    registry.faults.finish = true;
    try {
      const receipt = await archive.withTask(task, signal, async (bind) =>
        bind(async (grant) => {
          for (const changed of [
            { taskId: randomUUID() },
            { digest: sha256(Buffer.from("other")) },
            { bytes: data.length + 1 },
          ]) {
            const refused = await device.open(grant.serviceId);
            expect(
              await beginArchive(refused, { ...grant, ...changed }, signal),
            ).toEqual({ state: "rejected" });
            await once(refused, "close", { signal });
          }
          expect(registry.methods).toEqual([]);

          const wrongOffset = await device.open(grant.serviceId);
          expect(await beginArchive(wrongOffset, grant, signal)).toEqual({
            state: "ready",
            offset: 0,
          });
          const rejected = archiveReply(wrongOffset, signal);
          sendArchiveChunk(wrongOffset, 1, Buffer.alloc(0));
          expect(await rejected).toEqual({ state: "rejected" });
          await once(wrongOffset, "close", { signal });

          const incomplete = await device.open(grant.serviceId);
          expect(await beginArchive(incomplete, grant, signal)).toEqual({
            state: "ready",
            offset: 0,
          });
          sendArchiveChunk(incomplete, 0, data.subarray(0, 100), data.length);
          const disconnected = once(incomplete, "close", { signal });
          incomplete.close();
          await disconnected;
          expect(registry.patches).toEqual([]);

          const missingAck = await device.open(grant.serviceId);
          expect(await beginArchive(missingAck, grant, signal)).toEqual({
            state: "ready",
            offset: 0,
          });
          const partial = archiveReply(missingAck, signal);
          sendArchiveChunk(missingAck, 0, data);
          expect(await partial).toEqual({ state: "retry" });
          await once(missingAck, "close", { signal });

          const resumed = await device.open(grant.serviceId);
          expect(await beginArchive(resumed, grant, signal)).toEqual({
            state: "ready",
            offset: 3,
          });
          const heartbeat = once(device.control, "message", { signal });
          const confirmed = archiveReply(resumed, signal);
          sendArchiveChunk(resumed, 3, data.subarray(3));
          device.control.send(JSON.stringify({ type: "sync" }));
          expect(JSON.parse(String((await heartbeat)[0])).type).toBe("state");
          expect(await confirmed).toEqual({
            state: "ready",
            offset: data.length,
          });
          expect(registry.blobs.size).toBe(0);
          const commitLost = archiveReply(resumed, signal);
          sendArchiveChunk(resumed, data.length, Buffer.alloc(0));
          expect(await commitLost).toEqual({ state: "retry" });
          await once(resumed, "close", { signal });

          const duplicate = await device.open(grant.serviceId);
          expect(await beginArchive(duplicate, grant, signal)).toEqual({
            state: "stored",
            offset: data.length,
          });
          await once(duplicate, "close", { signal });
        }),
      );
      expect(receipt).toEqual({ digest: task.digest, bytes: task.bytes });
      await expect(
        archive.withTask(task, signal, (bind) =>
          bind(async (grant) => {
            const duplicate = await device.open(grant.serviceId);
            expect(await beginArchive(duplicate, grant, signal)).toEqual({
              state: "stored",
              offset: data.length,
            });
          }),
        ),
      ).resolves.toEqual(receipt);
      expect(registry.blobs.get(task.digest)).toEqual(data);
      expect(registry.patches).toEqual([0, 3]);
      expect(
        registry.methods.filter((method) => method === "POST"),
      ).toHaveLength(1);
      expect(
        registry.methods.filter((method) => method === "PUT"),
      ).toHaveLength(1);
    } finally {
      await device.close();
      await registry.close();
    }
  },
  15_000,
);

it("revokes the old archive binding and resumes on the replacement control", async () => {
  const device = await setupDeviceService(false);
  const registry = await archiveRegistry();
  const signal = AbortSignal.timeout(5000);
  const data = Buffer.from("verified prefix and remaining bytes");
  const task = {
    enrollmentId: device.enrollment,
    taskId: randomUUID(),
    digest: sha256(data),
    bytes: data.length,
  };
  const archive = new RegistryUploadTasks(device.relay, {
    origin: registry.origin,
    repository: "hitchlet/archives",
    credential: registryCredential,
  });
  try {
    await archive.withTask(task, signal, async (bind) => {
      let replacement: WebSocket | undefined;
      await bind(async (grant, session) => {
        const ws = await device.open(grant.serviceId);
        expect(await beginArchive(ws, grant, signal)).toEqual({
          state: "ready",
          offset: 0,
        });
        const confirmed = archiveReply(ws, signal);
        sendArchiveChunk(ws, 0, data.subarray(0, 7));
        expect(await confirmed).toEqual({ state: "ready", offset: 7 });
        const closed = once(ws, "close", { signal });
        replacement = await device.connect();
        expect(session.aborted).toBe(true);
        await closed;
        await device.refused(grant.serviceId, replacement);
      });
      await bind(async (grant) => {
        const ws = await device.open(grant.serviceId, replacement);
        expect(await beginArchive(ws, grant, signal)).toEqual({
          state: "ready",
          offset: 7,
        });
        const confirmed = archiveReply(ws, signal);
        sendArchiveChunk(ws, 7, data.subarray(7));
        expect(await confirmed).toEqual({
          state: "ready",
          offset: data.length,
        });
        const committed = archiveReply(ws, signal);
        sendArchiveChunk(ws, data.length, Buffer.alloc(0));
        expect(await committed).toEqual({
          state: "stored",
          offset: data.length,
        });
      });
    });
    expect(registry.patches).toEqual([0, 7]);
    expect(registry.blobs.get(task.digest)).toEqual(data);
  } finally {
    await device.close();
    await registry.close();
  }
});

it.each(["digest mismatch", "cancellation"])(
  "keeps incomplete archives unpublished after %s",
  async (failure) => {
    const device = await setupDeviceService(false);
    const registry = await archiveRegistry();
    const cancel = new AbortController();
    const signal = AbortSignal.timeout(5000);
    const task = {
      enrollmentId: device.enrollment,
      taskId: randomUUID(),
      digest: sha256(Buffer.from("valid")),
      bytes: 5,
    };
    const archive = new RegistryUploadTasks(device.relay, {
      origin: registry.origin,
      repository: "hitchlet/archives",
      credential: registryCredential,
    });
    let serviceId = "";
    try {
      await expect(
        archive.withTask(
          task,
          AbortSignal.any([cancel.signal, signal]),
          (bind) =>
            bind(async (grant) => {
              serviceId = grant.serviceId;
              const ws = await device.open(grant.serviceId);
              expect(await beginArchive(ws, grant, signal)).toEqual({
                state: "ready",
                offset: 0,
              });
              const confirmed = archiveReply(ws, signal);
              sendArchiveChunk(ws, 0, Buffer.from("wrong"));
              expect(await confirmed).toEqual({ state: "ready", offset: 5 });
              const closed = once(ws, "close", { signal });
              if (failure === "cancellation")
                cancel.abort(new Error("archive cancelled"));
              else {
                const rejected = archiveReply(ws, signal);
                sendArchiveChunk(ws, 5, Buffer.alloc(0));
                expect(await rejected).toEqual({ state: "rejected" });
              }
              await closed;
            }),
        ),
      ).rejects.toThrow(
        failure === "cancellation" ? "archive cancelled" : "unconfirmed",
      );
      await device.refused(serviceId);
      expect(registry.blobs.size).toBe(0);
      expect(registry.methods).not.toContain("PUT");
      expect(registry.deleted).toHaveLength(1);
    } finally {
      await device.close();
      await registry.close();
    }
  },
);
