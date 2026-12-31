import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RuntimeStorageFacts } from "../src/storage.js";
import { RuntimeDockerCheckoutRequestSchema } from "@hitchlet/contracts/internal";

it("uses a verified native backing, two independent slots, same-point transfer, and fresh readonly restore", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-native-checkout-test-")),
  );
  const identity = {
    installationId: "install",
    runtimeIdentityId: "runtime",
    nativeEngineId: "engine",
  };
  const mounts = "1 0 1:2 / / rw - ext4 /dev/test rw\n";
  const nativeRoot = join(root, "docker");
  await mkdir(nativeRoot);
  const volumes = new Map<
    string,
    {
      name: string;
      driver: string;
      labels: Record<string, unknown>;
      options: Record<string, unknown>;
      mountpoint: string;
    }
  >();
  let host = mounts;
  const worker = new RuntimeStorageFacts(
    identity,
    [
      {
        sourceRef: root,
        protocol: "local",
        secretVersionRef: null,
        mountPoint: "/",
        mountSource: "/dev/test",
      },
    ],
    {
      assertEngine: async () => "engine",
      imageStoreRoot: async () => nativeRoot,
      workspaceVolume: async (name) => volumes.get(name),
    },
    async () => mounts,
    Date.now,
    async () => host,
  );
  try {
    const probe = await worker.engineWorkspace({
      ...identity,
      requestId: randomUUID(),
      action: "probe",
      location: { kind: "local", path: root },
    });
    if (probe.action !== "probe") throw Error("probe mismatch");
    const storage = { ...probe.location, revisionId: randomUUID() };
    const fence = {
      operationId: randomUUID(),
      ticketId: randomUUID(),
      leaseId: randomUUID(),
      allocationId: randomUUID(),
      generation: 1,
      controlVersion: 1,
    };
    const secondFence = {
      ...fence,
      operationId: randomUUID(),
      ticketId: randomUUID(),
      leaseId: randomUUID(),
      allocationId: randomUUID(),
    };
    const blank = join(root, ".hitchlet-checkout-runtime", "blank");
    const inputs = [0, 1].map((i) => ({
      slotId: randomUUID(),
      versionId: randomUUID(),
      volumeName: "hitchlet-test-" + i,
      target: "/workspace/" + i,
      lowerDirs: [blank],
    }));
    const send = (payload: unknown) =>
      worker.checkoutWorkspace(
        RuntimeDockerCheckoutRequestSchema.parse(payload),
      );
    const request = (
      input: (typeof inputs)[number],
      extra: Record<string, unknown>,
    ) => ({
      requestId: randomUUID(),
      ...identity,
      storage,
      fence,
      input,
      ...extra,
    });
    const results = await Promise.all(
      inputs.map((input) =>
        send(request(input, { action: "checkout.prepare" })),
      ),
    );
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i]!,
        result = results[i]!;
      if (result.action !== "checkout.prepare") throw Error("prepare mismatch");
      const upper = result.branch.options.o
        .split(",")
        .find((v) => v.startsWith("upperdir="))!
        .slice(9);
      await writeFile(join(upper, "file"), "slot-" + i);
      const mountpoint = join(nativeRoot, "volumes", input.volumeName, "_data");
      volumes.set(input.volumeName, {
        name: input.volumeName,
        driver: "local",
        labels: {
          "io.hitchlet.installation": "install",
          "io.hitchlet.allocation": fence.allocationId,
          "io.hitchlet.generation": "1",
          "io.hitchlet.workspace-slot": input.slotId,
          "io.hitchlet.workspace-parent": input.versionId,
        },
        options: result.branch.options,
        mountpoint,
      });
    }
    const stopPointId = randomUUID(),
      targets = inputs.map((input) => ({
        slot: { kind: "workspace", slotId: input.slotId },
        parentVersionId: input.versionId,
        replicaId: randomUUID(),
      }));
    host =
      mounts +
      `2 1 0:40 / ${volumes.get(inputs[0]!.volumeName)!.mountpoint} rw - overlay overlay rw\n`;
    await expect(
      send(
        request(inputs[0]!, {
          action: "checkout.protect",
          stopPointId,
          target: targets[0],
        }),
      ),
    ).rejects.toThrow("still mounted");
    host = mounts;
    const proofs = await Promise.all(
      inputs.map((input, i) =>
        send(
          request(input, {
            action: "checkout.protect",
            stopPointId,
            target: targets[i],
          }),
        ),
      ),
    );
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i]!,
        target = targets[i]!,
        proof = proofs[i]!;
      if (proof.action !== "checkout.protect") throw Error("capture mismatch");
      const replica = join(
        root,
        ".hitchlet-checkout-runtime",
        "replicas",
        target.replicaId,
        "upper",
      );
      expect(await readFile(join(replica, "file"), "utf8")).toBe("slot-" + i);
      volumes.delete(input.volumeName);
      const transfer = {
        replicaId: target.replicaId,
        stopPointId,
        evidenceId: proof.evidenceId,
      };
      await send(request(input, { action: "checkout.settle", transfer }));
      const next = {
        ...input,
        volumeName: input.volumeName + "-new",
        versionId: randomUUID(),
        lowerDirs: [replica, blank],
      };
      const restored = await send(
        request(next, { action: "checkout.prepare", fence: secondFence }),
      );
      if (restored.action !== "checkout.prepare")
        throw Error("restore mismatch");
      expect(restored.branch.options.o).toContain(
        "lowerdir=" + replica + ":" + blank,
      );
      await send(
        request(next, { action: "checkout.settle", fence: secondFence }),
      );
      expect(await readFile(join(replica, "file"), "utf8")).toBe("slot-" + i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
