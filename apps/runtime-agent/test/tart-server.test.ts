import { afterEach, beforeEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { FileJournal } from "../src/journal.js";
import { currentCommandDeadlineMs } from "../src/command-exec.js";
import {
  createTartRuntimeOperations,
  createTartRuntimeServer,
} from "../src/tart-server.js";
import { serveVmRuntimeStdio } from "../src/vm-stdio.js";
import type {
  TartAllocationIdentity,
  TartInspection,
  TartReconcileRequest,
  TartRuntimeFacts,
} from "@hitchlet/contracts/internal";

const identity: TartAllocationIdentity = {
  installationId: "install-1",
  runtimeIdentityId: "runtime-1",
  connectionRevisionId: "rev-1",
  allocationId: "alloc-1",
  generation: 1,
  operationId: "op-1",
  controlVersion: 1,
  purpose: "tenant",
};
const inspection: TartInspection = {
  presence: "absent",
  identity,
  inventoryCompleteness: "complete",
};
const facts: TartRuntimeFacts = {
  nativeRuntimeNamespaceId: "3b241101-e2bb-4255-8caf-4136c566a962",
  tartVersion: "tart 2.fixture",
  hostOS: "macos",
  hostArch: "arm64",
  hostCpuCount: 12,
  hostMemoryBytes: 64 * 1024 * 1024 * 1024,
  templates: [],
};

let root = "";
let server: https.Server;
let cert: Buffer;
let key: Buffer;
let origin: URL;
let journal: FileJournal;
let operations: ReturnType<typeof createTartRuntimeOperations>;
let calls: string[];
let destroyLog: string[];
let destroyHook: (owner: TartAllocationIdentity) => Promise<TartInspection>;
let reconcileHook: (request: TartReconcileRequest) => Promise<TartInspection>;
let observedActionDeadline: number | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hitchlet-tart-server-"));
  const keyPath = join(root, "key.pem"),
    certPath = join(root, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  cert = await readFile(certPath);
  key = await readFile(keyPath);
  await writeFile(join(root, "token"), "fixture-token\n", { mode: 0o600 });
  journal = new FileJournal(join(root, "journal.json"));
  await journal.initialize();
  calls = [];
  destroyLog = [];
  destroyHook = async () => inspection;
  reconcileHook = async () => inspection;
  observedActionDeadline = undefined;
  const driver = {
    inspect: async () => {
      calls.push("inspect");
      observedActionDeadline = currentCommandDeadlineMs();
      return inspection;
    },
    reconcile: async (request: TartReconcileRequest) => {
      calls.push("reconcile");
      return reconcileHook(request);
    },
    projectNetwork: async () => {
      calls.push("network.project");
      return inspection;
    },
    bootstrapApply: async () => {
      calls.push("bootstrap.apply");
      return inspection;
    },
    destroy: async (owner: TartAllocationIdentity) => {
      calls.push("destroy");
      destroyLog.push(owner.allocationId);
      return destroyHook(owner);
    },
  };
  operations = createTartRuntimeOperations(
    { ...identity, nativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId },
    driver,
    journal,
    async () => facts,
  );
  server = await createTartRuntimeServer(
    {
      host: "127.0.0.1",
      port: 0,
      installationId: identity.installationId,
      runtimeIdentityId: identity.runtimeIdentityId,
      nativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId,
      tokenFile: join(root, "token"),
      caFile: certPath,
      certFile: certPath,
      keyFile: keyPath,
    },
    driver,
    journal,
    async () => facts,
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  origin = new URL(`https://127.0.0.1:${address.port}/`);
});

afterEach(async () => {
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

it("accepts only a bound guest project action without echoing or persisting its one-time enrollment", async () => {
  const target = {
    origin: "https://project.invalid",
    hostname: "h-" + "a".repeat(32),
    setupKey: "temporary-guest-enrollment",
  };
  const request = {
    requestNonce: randomUUID(),
    controllerEpoch: 4,
    deadline: new Date(Date.now() + 60000).toISOString(),
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    action: { kind: "network.project", identity, request: target },
  };
  const path = "/v1/tart/actions";
  expect((await post(path, request, { token: "invalid" })).status).toBe(401);
  expect(
    (
      await post(path, {
        ...request,
        action: {
          ...request.action,
          identity: { ...identity, runtimeIdentityId: "other" },
        },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await post(path, {
        ...request,
        action: {
          ...request.action,
          request: { ...target, script: "arbitrary" },
        },
      })
    ).status,
  ).toBe(400);
  const response = await post(path, request);
  expect(response.status).toBe(200);
  expect(calls).toEqual(["network.project"]);
  expect(JSON.stringify(response.body)).not.toContain(target.setupKey);
  expect(await readFile(join(root, "journal.json"), "utf8")).not.toContain(
    target.setupKey,
  );
});

it("serves only authenticated, runtime-bound, nonce-echoed Tart actions and persists epoch fencing", async () => {
  const request = {
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a963",
    deadline: new Date(Date.now() + 120_000).toISOString(),
    controllerEpoch: 5,
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    action: { kind: "inspect", identity },
  };
  const response = await post("/v1/tart/actions", request);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    requestNonce: request.requestNonce,
    installationId: identity.installationId,
    result: inspection,
  });
  expect(observedActionDeadline).toBe(Date.parse(request.deadline));
  expect(journal.epoch).toBe(5);

  const stale = await post("/v1/tart/actions", {
    ...request,
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a964",
    controllerEpoch: 4,
  });
  expect(stale.status).toBe(409);
  expect(calls).toEqual(["inspect"]);

  const mismatch = await post("/v1/tart/actions", {
    ...request,
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a965",
    runtimeIdentityId: "foreign-runtime",
  });
  expect(mismatch.status).toBe(400);
  const unauthorized = await post("/v1/tart/actions", request, {
    token: "wrong-token",
  });
  expect(unauthorized.status).toBe(401);
  expect(calls).toEqual(["inspect"]);
  const expired = await post("/v1/tart/actions", {
    ...request,
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a967",
    deadline: new Date(Date.now() - 1_000).toISOString(),
  });
  expect(expired.status).toBe(408);
  const longerDeadline = new Date(Date.now() + 300_000).toISOString();
  const longer = await post("/v1/tart/actions", {
    ...request,
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a968",
    deadline: longerDeadline,
  });
  expect(longer.status).toBe(200);
  expect(observedActionDeadline).toBe(Date.parse(longerDeadline));
  expect(calls).toEqual(["inspect", "inspect"]);
  const bootstrap = await post("/v1/tart/actions", {
    ...request,
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a970",
    action: {
      kind: "bootstrap.apply",
      identity,
      request: {
        identity,
        nonce: "nonce-0123456789abcdef",
        account: "admin",
        clientPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        clientPublicKeyFingerprint:
          "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        networkEvidence: {
          reference: "network-evidence",
          revisionId: "network-revision",
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
      },
    },
  });
  expect(bootstrap.status).toBe(200);
  expect(calls).toEqual(["inspect", "inspect", "bootstrap.apply"]);
  await expect(
    postRaw("/v1/tart/actions", Buffer.from(JSON.stringify(request)), {
      clientCertificate: false,
    }),
  ).rejects.toBeDefined();
});

it("keeps allocation actions ordered while another allocation advances the epoch", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (entered = resolve));
  const ownerA = { ...identity, allocationId: "alloc-a" };
  const ownerB = { ...identity, allocationId: "alloc-b" };
  reconcileHook = async (request) => {
    if (request.identity.allocationId === ownerA.allocationId) {
      entered();
      await gate;
    }
    return inspection;
  };
  const request = (
    owner: TartAllocationIdentity,
    epoch: number,
    suffix: string,
    lifetimeMs = 120_000,
  ) => ({
    requestNonce: `3b241101-e2bb-4255-8caf-4136c566a${suffix}`,
    deadline: new Date(Date.now() + lifetimeMs).toISOString(),
    controllerEpoch: epoch,
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    action: { kind: "destroy", identity: owner },
  });
  const cloneRequest: TartReconcileRequest = {
    identity: ownerA,
    template: {
      source: "local",
      name: "fixture-template",
      guestOS: "linux",
      guestArch: "arm64",
      configSha256: "a".repeat(64),
    },
    resources: { cpus: 4, memoryMiB: 4096 },
    network: {
      grantId: "grant-1",
      revisionId: "network-revision-1",
      frozenPlatformDenyRevisionId: "deny-1",
      platformDenyRevisionId: "deny-2",
      mode: "isolated_vm",
      enforcement: "tart_agent",
      ipv6: "disabled",
      allowedEgress: [],
      allowedIngressSourceCidrs: [],
      accessSourceCidrs: [],
      accessPorts: [],
      managementDenyRules: [],
      contractHash: `sha256:${"a".repeat(64)}`,
    },
  };
  const active = post("/v1/tart/actions", {
    ...request(ownerA, 4, "971"),
    action: { kind: "reconcile", request: cloneRequest },
  });
  await started;
  const queuedOldEpoch = post("/v1/tart/actions", request(ownerA, 4, "972"));
  const queuedCurrentEpoch = post(
    "/v1/tart/actions",
    request(ownerA, 5, "975"),
  );
  const queuedExpired = post(
    "/v1/tart/actions",
    request(ownerA, 5, "974", 100),
  );
  const independentCleanup = await post(
    "/v1/tart/actions",
    request(ownerB, 5, "973"),
  );
  expect(independentCleanup.status).toBe(200);
  expect(journal.epoch).toBe(5);
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  expect((await active).status).toBe(200);
  expect((await queuedOldEpoch).status).toBe(409);
  expect((await queuedCurrentEpoch).status).toBe(200);
  expect((await queuedExpired).status).toBe(408);
  expect(calls).toEqual(["reconcile", "destroy", "destroy"]);
  expect(destroyLog).toEqual(["alloc-b", "alloc-a"]);
});

it("accepts only a namespace-bound validation challenge and reports absent native evidence", async () => {
  const challengeId = randomUUID();
  const action = {
    kind: "checkout.verify",
    challengeId,
    artifactDigest: "sha256:" + "a".repeat(64),
    workspaceSlotCount: 2,
    request: {
      identity: { ...identity, purpose: "validation" },
      template: {
        source: "local",
        name: "fixture-template",
        guestOS: "darwin",
        guestArch: "arm64",
        configSha256: "a".repeat(64),
      },
      engineStorage: {
        kind: "local",
        path: "/fixture/placement",
        backingId: "b".repeat(64),
        revisionId: randomUUID(),
        requiredMiB: 0,
      },
      resources: { cpus: 4, memoryMiB: 4096 },
      network: {
        grantId: "grant",
        revisionId: "network-revision",
        frozenPlatformDenyRevisionId: "deny",
        platformDenyRevisionId: "deny",
        mode: "trusted_nat",
        enforcement: "tart_nat",
        ipv6: "not_enforced",
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        accessSourceCidrs: ["0.0.0.0/0"],
        accessPorts: [22],
        managementDenyRules: [],
        contractHash: "sha256:" + "c".repeat(64),
      },
    },
  };
  const request = {
    requestNonce: randomUUID(),
    expectedNativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    controllerEpoch: 2,
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    action,
  };
  const path = "/v1/tart/actions";
  expect(
    await post(path, {
      ...request,
      expectedNativeRuntimeNamespaceId: randomUUID(),
    }),
  ).toMatchObject({ status: 409 });
  expect(
    await post(path, {
      ...request,
      action: { ...action, request: { ...action.request, identity } },
    }),
  ).toMatchObject({ status: 400 });
  expect(await post(path, request)).toMatchObject({
    status: 200,
    body: {
      result: {
        kind: "checkout.verified",
        challengeId,
        result: {
          status: "unknown",
          reason: "tart_checkout_verification_unavailable",
        },
      },
    },
  });
  expect(calls).toEqual([]);
});

it("returns fixed read-only host facts and enforces the request body limit", async () => {
  const response = await post("/v1/tart/facts", {
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a966",
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
  });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    facts,
    requestNonce: "3b241101-e2bb-4255-8caf-4136c566a966",
  });
  expect(calls).toEqual([]);
  const oversized = await postRaw(
    "/v1/tart/facts",
    Buffer.alloc(256 * 1024 + 1, 0x20),
  );
  expect(oversized.status).toBe(413);
});

async function post(
  path: string,
  value: unknown,
  options: { token?: string } = {},
) {
  return postRaw(path, Buffer.from(JSON.stringify(value)), options);
}

async function postRaw(
  path: string,
  body: Buffer,
  options: { token?: string; clientCertificate?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const useClientCert = options.clientCertificate !== false;
    const request = https.request(
      new URL(path, origin),
      {
        method: "POST",
        ca: cert,
        ...(useClientCert ? { cert, key } : {}),
        rejectUnauthorized: true,
        headers: {
          authorization: `Bearer ${options.token ?? "fixture-token"}`,
          "content-type": "application/json",
          "content-length": body.byteLength,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            /* status-only response */
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    request.once("error", reject);
    request.end(body);
  });
}

it("runs frozen native actions over private pipes and persists their epoch", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveVmRuntimeStdio(
    operations,
    facts.nativeRuntimeNamespaceId,
    input,
    output,
  );
  const request = {
    requestNonce: randomUUID(),
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
  };
  async function exchange(
    operation: "facts" | "action",
    body: unknown,
    nativeRuntimeNamespaceId = facts.nativeRuntimeNamespaceId,
  ) {
    const id = randomUUID();
    const receipt = once(output, "data");
    input.write(
      JSON.stringify({
        id,
        operation,
        nativeRuntimeNamespaceId,
        request: body,
      }) + "\n",
    );
    const value = JSON.parse(String((await receipt)[0]));
    expect(value.id).toBe(id);
    return value;
  }
  try {
    expect(await exchange("facts", request)).toMatchObject({
      status: 200,
      body: { ...request, facts },
    });
    const action = {
      ...request,
      controllerEpoch: 7,
      deadline: new Date(Date.now() + 120_000).toISOString(),
      action: { kind: "destroy", identity },
    };
    expect(await exchange("action", action, randomUUID())).toMatchObject({
      status: 409,
    });
    expect(await exchange("action", action)).toMatchObject({
      status: 200,
      body: { result: inspection },
    });
    expect(
      await exchange("action", { ...action, controllerEpoch: 6 }),
    ).toMatchObject({
      status: 409,
    });
    expect(destroyLog).toEqual([identity.allocationId]);
    const reopened = new FileJournal(join(root, "journal.json"));
    await reopened.initialize();
    expect(reopened.epoch).toBe(7);
  } finally {
    input.end();
    await serving;
  }
});
