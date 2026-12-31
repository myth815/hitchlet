import { randomUUID as id } from "node:crypto";
import { Duplex, PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { exportMembers } from "@hitchlet/oci-client";
import {
  CheckoutContentSourceOffline,
  createCheckoutContentSelection,
} from "../src/bootstrap/providers/runtime/checkout-content-selection.js";
import { createVmCheckoutContent } from "../src/bootstrap/providers/runtime/vm-checkout-content.js";
import type {
  CheckoutContentPort,
  StorageContentSource,
} from "@hitchlet/sqlite/checkout-storage";
import type { VmRetainedContentSelection } from "@hitchlet/contracts/internal";
const frame = (kind: number, body: Buffer) => {
  const h = Buffer.alloc(5);
  h[0] = kind;
  h.writeUInt32BE(body.length, 1);
  return Buffer.concat([h, body]);
};
const packet = (kind: number, value: unknown) =>
  frame(kind, Buffer.from(JSON.stringify(value)));
const versionId = id(),
  owner = id(),
  slotId = id(),
  replicaId = id(),
  evidenceId = id(),
  stopPointId = id(),
  allocationId = id(),
  namespace = id(),
  enrollment = id();
const original = {
  installationId: id(),
  runtimeIdentityId: id(),
  connectionRevisionId: id(),
  allocationId,
  generation: 1,
  operationId: id(),
  controlVersion: 2,
  purpose: "tenant" as const,
};
const saveFence = {
  operationId: id(),
  ticketId: id(),
  leaseId: id(),
  allocationId,
  generation: 1,
  controlVersion: 2,
};
const locationRef = "tart-local:" + namespace + ":" + "a".repeat(64) + ":0",
  evidence = {
    replicaId,
    evidenceId,
    locationRef,
    releaseAuthority: { backendKind: "tart" },
  };
const sources = [
  {
    version: {
      view: {
        kind: "workspace",
        versionId,
        slotId,
        name: "Code",
        parentVersionIds: [],
        logicalBytes: 10,
        createdAt: new Date().toISOString(),
      },
      digests: [],
      chargedBytes: 10,
    },
    replicas: [
      {
        id: replicaId,
        version_id: versionId,
        kind: "local",
        location_ref: locationRef,
        evidence_json: JSON.stringify(evidence),
      },
    ],
  },
] satisfies readonly StorageContentSource[];
async function fixture(
  options: {
    status?: number;
    closed?: boolean;
    immediate?: boolean;
    offline?: boolean;
    backend?: "tart" | "hyperv";
  } = {},
) {
  const backend = options.backend ?? "tart";
  const retainedLocation =
    backend === "hyperv" ? "hyperv-local:fixture" : locationRef;
  const retainedEvidence = {
    ...evidence,
    locationRef: retainedLocation,
    releaseAuthority: { backendKind: backend },
  };
  const retainedSources = sources.map((source) => ({
    ...source,
    replicas: source.replicas.map((replica) => ({
      ...replica,
      location_ref: retainedLocation,
      evidence_json: JSON.stringify(retainedEvidence),
    })),
  }));
  const archive = exportMembers([
    {
      name: "proof",
      disk: {
        logicalBytes: 10,
        async *read(start = 0, end = 10) {
          yield Buffer.from("0123456789").subarray(start, end);
        },
      },
    },
  ]);
  const chunks: Uint8Array[] = [];
  for await (const c of archive.read()) chunks.push(c);
  const data = Buffer.concat(chunks);
  let selection: VmRetainedContentSelection | undefined,
    closes = 0;
  const authority = {
    async contentScope(o: string, v: string, r: string, l: string, e: string) {
      expect([o, v, r, l, e]).toEqual([
        owner,
        versionId,
        replicaId,
        retainedLocation,
        JSON.stringify(retainedEvidence),
      ]);
      return {
        backendKind: backend,
        enrollmentId: enrollment,
        nativeRuntimeNamespaceId: namespace,
        original,
        saveFence,
        stopPointId,
        evidence: retainedEvidence,
      };
    },
  };
  const channels = {
    commandState() {
      return options.offline ? ("offline" as const) : ("ready" as const);
    },
    async openStream<T>(
      e: string,
      command: (id: string) => { type: string; id: string },
      _signal: AbortSignal,
      use: (s: Duplex) => Promise<T>,
    ) {
      expect(e).toBe(enrollment);
      expect(command(id()).type).toBe(backend + ".content.query");
      const to = new PassThrough(),
        from = new PassThrough(),
        stream = Duplex.from({ readable: to, writable: from });
      let received = false,
        done = false;
      const finish = (complete: boolean) => {
        if (done) return;
        done = true;
        closes++;
        to.write(packet(2, { closed: options.closed ?? true, complete }));
        to.end();
      };
      from.on("data", (dataIn: Buffer) => {
        if (!received) {
          received = true;
          const request = JSON.parse(dataIn.toString());
          expect(request.nativeRuntimeNamespaceId).toBe(namespace);
          selection = request.request;
          expect(selection).toMatchObject({
            identity: original,
            saveFence,
            stopPointId,
            replicaId,
            evidenceId,
            locationRef: retainedLocation,
            slot: { kind: "workspace", slotId },
          });
          expect(request.request.path).toBeUndefined();
          const query = request.query;
          expect(query.kind === "file" || query.kind === "directory").toBe(
            true,
          );
          const metadata =
            query.kind === "directory"
              ? {
                  kind: "directory",
                  items: [{ kind: "file", name: "proof", sizeBytes: 10 }],
                  nextCursor: null,
                }
              : {
                  kind: "file",
                  metadata: {
                    fileName: "proof",
                    contentType: "application/octet-stream",
                    acceptRanges: true,
                    contentLength: query.range ? 4 : 10,
                    ...(query.range && {
                      contentRange: {
                        start: 2,
                        endInclusive: 5,
                        totalBytes: 10,
                      },
                    }),
                  },
                };
          to.write(
            packet(0, {
              status: options.status ?? 200,
              ...(!options.status && { metadata }),
            }),
          );
          if (options.status && options.status !== 200) {
            finish(false);
            return;
          }
          if (query.kind === "file") {
            const bytes = frame(
              1,
              Buffer.from(query.range ? "2345" : "0123456789"),
            );
            to.write(bytes.subarray(0, 3));
            to.write(bytes.subarray(3));
          }
          finish(true);
        } else {
          expect(dataIn.toString()).toBe("cancel");
          setTimeout(() => finish(false), 10);
        }
      });
      try {
        return await use(stream);
      } finally {
        from.destroy();
        to.destroy();
        stream.destroy();
      }
    },
  };
  const port = createVmCheckoutContent(authority, channels);
  return {
    port,
    retainedSources,
    selection: () => selection,
    closes: () => closes,
  };
}
const resource = { kind: "version" as const, versionId };
it("VM provider retained file range and cancellation wait for exact cleanup; only scoped logical path reaches native command; authority unchanged", async () => {
  const f = await fixture(),
    read = await f.port.read(
      owner,
      versionId,
      {
        kind: "file",
        resource,
        path: "proof",
        range: { start: 2, endInclusive: 5 },
      },
      sources,
    );
  if (read.kind !== "file") throw Error("fixture_file");
  expect(read.metadata.contentRange).toEqual({
    start: 2,
    endInclusive: 5,
    totalBytes: 10,
  });
  expect(await new Response(read.body).text()).toBe("2345");
  expect(f.selection()?.stopPointId).toBe(stopPointId);
  expect(f.closes()).toBe(1);
  const directory = await fixture({ immediate: true });
  expect(
    await directory.port.read(
      owner,
      versionId,
      { kind: "directory", resource },
      sources,
    ),
  ).toEqual({
    kind: "directory",
    items: [{ kind: "file", name: "proof", sizeBytes: 10 }],
    nextCursor: null,
  });
  expect(directory.closes()).toBe(1);
});
it("native unsupported filesystem is distinct from unconfirmed mount cleanup", async () => {
  const unsupported = await fixture({ status: 422 });
  await expect(
    unsupported.port.read(
      owner,
      versionId,
      { kind: "directory", resource },
      sources,
    ),
  ).rejects.toMatchObject({ code: "storage_content_unsupported" });
  const failed = await fixture({ closed: false });
  const read = await failed.port.read(
    owner,
    versionId,
    { kind: "file", resource, path: "proof" },
    sources,
  );
  if (read.kind !== "file") throw Error("fixture_file");
  await expect(new Response(read.body).arrayBuffer()).rejects.toBeTruthy();
});

it("offline current native VM does not start a mount and independently verified Registry export may proceed", async () => {
  const f = await fixture({ offline: true }),
    resource = { kind: "version" as const, versionId };
  const slots = [{ slot: "", versionId, sources }];
  await expect(f.port.export(owner, resource, slots)).rejects.toBeInstanceOf(
    CheckoutContentSourceOffline,
  );
  expect(f.selection()).toBeUndefined();
  expect(f.closes()).toBe(0);
  const registry: CheckoutContentPort = {
    async read() {
      throw Error("Registry fixture does not implement filesystem reads");
    },
    async export() {
      return {
        metadata: {
          fileName: "retained.tar",
          contentType: "application/x-tar",
          representation: "native-closure",
          acceptRanges: false,
        },
        body: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      };
    },
  };
  const selected = createCheckoutContentSelection([f.port], registry);
  expect(
    (await selected.export(owner, resource, slots)).metadata.representation,
  ).toBe("native-closure");
  expect(f.selection()).toBeUndefined();
  expect(f.closes()).toBe(0);
});

it("Hyper-V uses exact scoped native command, preserving original replica authority and raw position metadata", async () => {
  const f = await fixture({ backend: "hyperv" });
  const read = await f.port.read(
    owner,
    versionId,
    {
      kind: "file",
      resource,
      path: "proof",
      range: { start: 2, endInclusive: 5 },
    },
    f.retainedSources,
  );
  expect(read.kind).toBe("file");
  if (read.kind !== "file") throw Error("missing scoped file");
  expect(await new Response(read.body).text()).toBe("2345");
  expect(f.closes()).toBe(1);
});
