import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile as rawExec } from "node:child_process";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import { once } from "node:events";
import { expect, it } from "vitest";
import { DockerSocketTransport } from "@hitchlet/provider-docker";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { SQLiteCheckoutStorage } from "@hitchlet/sqlite/checkout-storage";
import { createDockerCheckoutContent } from "../src/bootstrap/providers/runtime/docker-checkout-content.js";

const exec = promisify(rawExec),
  id = randomUUID;
const socket = process.env.HITCHLET_CONTENT_QA_SOCKET;
const context = process.env.HITCHLET_CONTENT_QA_CONTEXT;
const profile = process.env.HITCHLET_CONTENT_QA_PROFILE;
const engine = process.env.HITCHLET_CONTENT_QA_ENGINE_ID;
const native = !!socket && !!context && !!profile && !!engine;
const body = async (stream: ReadableStream<Uint8Array>) =>
  Buffer.from(await new Response(stream).arrayBuffer());

it.skipIf(!native)(
  "actual stopped native Docker content: same-owner system/workspace directory, exact file range, combined tar and cancellation reclaim",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-native-content-"));
    const probe = "hitchlet-content-probe-" + id(),
      root = "/var/tmp/" + probe;
    const runtime = id(),
      node = id(),
      connection = id(),
      revision = id(),
      system = id(),
      workspace = id(),
      parent = id(),
      slot = id(),
      checkout = id(),
      systemReplica = id(),
      workspaceReplica = id(),
      systemEvidence = id(),
      workspaceEvidence = id();
    const nativeRoot = root + "/.hitchlet-checkout-" + runtime,
      upper = nativeRoot + "/replicas/" + workspaceReplica + "/upper";
    const tag = "hitchlet-checkout-" + systemReplica + ":captured";
    const docker = (...args: string[]) =>
      exec("docker", ["--context", context!, ...args]);
    const host = (...args: string[]) =>
      exec("colima", ["ssh", "-p", profile!, "--", "sudo", ...args]);
    const db = await openStorage(directory);
    const names = new Set<string>();
    try {
      expect((await docker("info", "--format", "{{.ID}}")).stdout.trim()).toBe(
        engine,
      );
      const { consumerId, imageVersionId } =
        await initializeSimulatorLedger(db);
      const imageId = (
        await docker("image", "inspect", "alpine:3.22", "--format", "{{.Id}}")
      ).stdout.trim();
      await docker("tag", imageId, tag);
      await host("mkdir", "-p", upper + "/sub", nativeRoot + "/blank");
      await host(
        "sh",
        "-c",
        `printf '0123456789' > '${upper}/sub/data'; ln -s /etc '${upper}/escape'; printf '%s' '${JSON.stringify({ replicaId: workspaceReplica, evidenceId: workspaceEvidence, parentVersionId: parent, slotId: slot })}' > '${nativeRoot}/replicas/${workspaceReplica}/owner.json'`,
      );
      const now = Date.now(),
        at = new Date(now).toISOString();
      const machine = (await db.get<{ id: string }>("SELECT id FROM machines"))!
        .id;
      const pool = (await db.get<{ id: string }>(
        "SELECT id FROM capacity_pools",
      ))!.id;
      await db.batchTransaction([
        {
          kind: "run",
          sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,engine_storage_json,created_at_ms) VALUES(?,'docker','docker_engine',?,?,?)",
          params: [
            runtime,
            engine!,
            JSON.stringify({
              kind: "local",
              path: root,
              revisionId: id(),
              backingId: "a".repeat(64),
            }),
            now,
          ],
        },
        {
          kind: "run",
          sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,'docker',?,?,?)",
          params: [connection, runtime, now, now],
        },
        {
          kind: "run",
          sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'fixture://exact-native','fixture',?,?,?,?)",
          params: [revision, connection, runtime, now, "{}", now],
        },
        {
          kind: "run",
          sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
          params: [revision, connection],
        },
        {
          kind: "run",
          sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,created_at_ms,updated_at_ms) VALUES(?,?,'Content test','docker',?,?,?,'disabled',?,?)",
          params: [node, machine, connection, runtime, pool, now, now],
        },
      ]);
      const versions = [
        {
          kind: "system",
          versionId: system,
          imageVersionId,
          parentVersionIds: [],
          logicalBytes: 1,
          createdAt: at,
        },
        {
          kind: "workspace",
          versionId: parent,
          slotId: slot,
          name: "Code",
          parentVersionIds: [],
          logicalBytes: 0,
          createdAt: at,
        },
        {
          kind: "workspace",
          versionId: workspace,
          slotId: slot,
          name: "Code",
          parentVersionIds: [parent],
          logicalBytes: 10,
          createdAt: at,
        },
      ];
      for (const v of versions)
        await db.run(
          "INSERT INTO checkout_storage_versions(owner_id,id,kind,slot_id,view_json,platform_json,digests_json,charged_bytes) VALUES(?,?,?,?,?,?,?,?)",
          [
            consumerId,
            v.versionId,
            v.kind,
            v.kind === "workspace" ? slot : null,
            JSON.stringify(v),
            v.kind === "system"
              ? JSON.stringify({
                  kind: "container",
                  os: "linux",
                  architecture: "arm64",
                })
              : null,
            JSON.stringify(
              v.versionId === parent ? ["blank:workspace"] : ["fixture"],
            ),
            v.logicalBytes,
          ],
        );
      await db.run(
        "INSERT INTO checkout_storage_parents(owner_id,child_id,parent_id) VALUES(?,?,?)",
        [consumerId, workspace, parent],
      );
      for (const [replica, version, location, evidenceId] of [
        [systemReplica, system, "docker-image:" + imageId, systemEvidence],
        [
          workspaceReplica,
          workspace,
          "docker-overlay:" + upper,
          workspaceEvidence,
        ],
      ] as const)
        await db.run(
          "INSERT INTO checkout_storage_replicas(owner_id,id,version_id,kind,location_ref,evidence_json) VALUES(?,?,?,'local',?,?)",
          [
            consumerId,
            replica,
            version,
            location,
            JSON.stringify({
              replicaId: replica,
              evidenceId,
              locationRef: location,
              nodeId: node,
              runtimeIdentityId: runtime,
              roots: [],
            }),
          ],
        );
      await db.run(
        "INSERT INTO checkout_storage_checkouts(owner_id,id,view_json) VALUES(?,?,?)",
        [
          consumerId,
          checkout,
          JSON.stringify({
            checkoutId: checkout,
            systemVersionId: system,
            workspaces: [{ slotId: slot, versionId: workspace, name: "Code" }],
            stopPointId: id(),
            savedAt: at,
          }),
        ],
      );
      await db.run(
        "INSERT INTO checkout_storage_checkout_disks(owner_id,checkout_id,slot_key,version_id) VALUES(?,?,?,?),(?,?,?,?)",
        [
          consumerId,
          checkout,
          "system",
          system,
          consumerId,
          checkout,
          slot,
          workspace,
        ],
      );
      await db.run(
        "INSERT INTO checkout_storage_references(owner_id,id,kind,resource_id,created_at) VALUES(?,?,'checkout',?,?)",
        [consumerId, id(), checkout, at],
      );
      const real = new DockerSocketTransport(async (use, signal) => {
        const conn = createConnection(socket!);
        const abort = () => conn.destroy();
        signal.addEventListener("abort", abort, { once: true });
        try {
          await once(conn, "connect");
          await use(conn);
        } finally {
          signal.removeEventListener("abort", abort);
          conn.destroy();
        }
      });
      const content = createDockerCheckoutContent(db, {
        async forRevision(r) {
          expect(r).toBe(revision);
          return {
            send(input) {
              if (
                input.method === "POST" &&
                input.path.startsWith("containers/create?name=")
              )
                names.add(decodeURIComponent(input.path.split("=")[1]!));
              return real.send(input);
            },
          };
        },
      });
      const storage = new SQLiteCheckoutStorage(db, content),
        resource = { kind: "checkout" as const, checkoutId: checkout },
        workspaceSlot = { kind: "workspace" as const, slotId: slot };
      await expect(
        storage.read(id(), {
          resource,
          slot: workspaceSlot,
          kind: "directory",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      const listed = await storage.read(consumerId, {
        resource,
        slot: workspaceSlot,
        kind: "directory",
      });
      expect(listed).toEqual({
        kind: "directory",
        items: [{ kind: "directory", name: "sub" }],
        nextCursor: null,
      });
      const ranged = await storage.read(consumerId, {
        resource,
        slot: workspaceSlot,
        kind: "file",
        path: "sub/data",
        range: { start: 2, endInclusive: 5 },
      });
      expect(ranged.kind).toBe("file");
      if (ranged.kind !== "file") throw Error("expected file");
      expect(ranged.metadata.contentRange).toEqual({
        start: 2,
        endInclusive: 5,
        totalBytes: 10,
      });
      expect((await body(ranged.body)).toString()).toBe("2345");
      await expect(
        storage.read(consumerId, {
          resource,
          slot: workspaceSlot,
          kind: "file",
          path: "escape/alpine-release",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      const rootFile = await storage.read(consumerId, {
        resource,
        slot: { kind: "system" },
        kind: "file",
        path: "etc/alpine-release",
      });
      expect(rootFile.kind).toBe("file");
      if (rootFile.kind !== "file") throw Error("expected file");
      expect((await body(rootFile.body)).toString()).toMatch(/^3\.22/);
      const unused = await storage.read(consumerId, {
        resource,
        slot: workspaceSlot,
        kind: "file",
        path: "sub/data",
      });
      if (unused.kind !== "file") throw Error("expected file");
      await unused.body.cancel();
      const bundle = await storage.export(consumerId, resource);
      const tar = join(directory, "content.tar");
      await writeFile(tar, await body(bundle.body));
      const files = (await exec("tar", ["-tf", tar])).stdout;
      expect(files).toContain("system/etc/alpine-release");
      expect(files).toContain("workspaces/" + slot + "/sub/data");
      for (const name of names) {
        await expect(
          docker("container", "inspect", name),
        ).rejects.toBeDefined();
        await expect(docker("volume", "inspect", name)).rejects.toBeDefined();
      }
      await db.check();
      console.log(
        JSON.stringify({
          engine,
          exactWorkspaceRange: "2345",
          system: true,
          combinedExport: true,
          cleanup: [...names].length,
        }),
      );
    } finally {
      // Cleanup is exact candidate-owned names only, no broad Docker prune.
      for (const name of names)
        if (name.startsWith("hitchlet-content-")) {
          await docker("rm", "-f", "-v", name).catch(() => undefined);
          await docker("volume", "rm", name).catch(() => undefined);
        }
      await docker("image", "rm", tag).catch(() => undefined);
      await host("rm", "-rf", root).catch(() => undefined);
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60000,
);
