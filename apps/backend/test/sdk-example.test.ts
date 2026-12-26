import { roleScopes } from "@hitchlet/access";
import { fixtureLogto } from "./fixtures/logto.js";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { HitchletClient } from "@hitchlet/sdk";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";

const runNode = promisify(execFile);

it("recovers the original public SDK application in another consumer process", async () => {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-sdk-example-"));
  const dataDir = join(root, "ledger");
  try {
    const { stdout: seed } = await runNode(
      process.execPath,
      [resolve("dist/cli/init-simulator.js")],
      { env: { ...process.env, DATA_DIR: dataDir } },
    );
    const consumerId = seed.match(/Consumer ID: (\S+)/)?.[1];
    const versionId = seed.match(/Image version: (\S+)/)?.[1];
    const networkProfileId = seed.match(/Network profile: (\S+)/)?.[1];
    if (!consumerId || !versionId || !networkProfileId)
      throw new Error("Incomplete disposable Simulator seed");
    const logto = await fixtureLogto(join(root, "logto.json"));
    await logto.writeMachines({
      consumer: { consumerId, scopes: roleScopes("consumer") },
    });
    const token = await logto.token("consumer");
    const storage = await openStorage(dataDir);
    try {
      const app = await buildApp(
        loadConfig({
          DATA_DIR: dataDir,
          HITCHLET_LOGTO_FILE: logto.configFile,
          SIMULATOR_DATA_DIR: join(root, "simulator"),
          EXECUTION_MODE: "simulator",
          HOST: "127.0.0.1",
          LOG_LEVEL: "silent",
        }),
        { storage },
      );
      try {
        const origin = await app.listen({ host: "127.0.0.1", port: 0 });
        const example = await runNode(
          process.execPath,
          [resolve("../../packages/sdk/examples/consumer-import.mjs")],
          { env: { ...process.env, HITCHLET_ORIGIN: origin } },
        );
        expect(example.stdout).toContain("Hitchlet API is");
        const path = join(root, "prepared.json");
        const env = {
          ...process.env,
          HITCHLET_ORIGIN: origin,
          HITCHLET_ACCESS_TOKEN: token,
          PREPARED_PATH: path,
          REQUEST: JSON.stringify({
            image: { versionId },
            resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
            networkProfileId,
            lease: { requestedSeconds: 900 },
          }),
        };
        const first = await runNode(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
            import { writeFile } from "node:fs/promises";
            import { HitchletClient } from "@hitchlet/sdk";
            const client = new HitchletClient(process.env.HITCHLET_ORIGIN, {
              auth: { kind: "bearer", token: process.env.HITCHLET_ACCESS_TOKEN },
              async fetch(input, init) {
                const response = await fetch(input, init);
                if (!response.ok) return response;
                await response.arrayBuffer();
                throw new TypeError("accepted response lost");
              },
            });
            try {
              await client.tickets.acquire(JSON.parse(process.env.REQUEST), {
                idempotencyKey: "process-recovery",
                onPrepared: command => writeFile(process.env.PREPARED_PATH, JSON.stringify(command), { mode: 0o600 }),
              });
            } catch (error) {
              if (error.code !== "NETWORK_RESULT_UNKNOWN") throw error;
              console.log(error.code);
            }
          `,
          ],
          { env },
        );
        expect(first.stdout.trim()).toBe("NETWORK_RESULT_UNKNOWN");
        expect(await readFile(path, "utf8")).not.toContain(token);
        const second = await runNode(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
            import { readFile } from "node:fs/promises";
            import { HitchletClient } from "@hitchlet/sdk";
            const client = new HitchletClient(process.env.HITCHLET_ORIGIN, {
              auth: { kind: "bearer", token: process.env.HITCHLET_ACCESS_TOKEN },
            });
            const command = JSON.parse(await readFile(process.env.PREPARED_PATH, "utf8"));
            const decision = await client.tickets.lookupAcquire(command);
            if (decision.outcome !== "accepted") throw new Error("Missing accepted Ticket");
            const receipt = await client.tickets.acquire(command.request, { idempotencyKey: command.idempotencyKey });
            if (receipt.ticket.id !== decision.ticketId) throw new Error("Acquisition changed identity");
            console.log(receipt.ticket.id);
          `,
          ],
          { env },
        );
        const ticketId = second.stdout.trim();
        expect(await storage.all("SELECT id FROM tickets")).toEqual([
          { id: ticketId },
        ]);
        const client = new HitchletClient(origin, {
          auth: { kind: "bearer", token },
        });
        expect(await client.tickets.get(ticketId)).toMatchObject({
          status: "pending",
        });
        expect(await client.tickets.end(ticketId)).toMatchObject({
          status: "closed",
        });
      } finally {
        await app.close();
      }
    } finally {
      await storage.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
