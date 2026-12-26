import { fixtureSeedLogto } from "./fixtures/logto.js";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";

it("saves cloud accounts by version without exposing their keys or allowing tenant writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-cloud-"));
  try {
    const keyFile = join(directory, "test.key");
    await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    const storage = await openStorage(directory);
    try {
      const users = await fixtureSeedLogto(
        storage,
        directory,
        await initializeSimulatorLedger(storage),
      );
      const secrets = await LocalSecretStore.open(directory, keyFile);
      const app = await buildApp(
        loadConfig({
          DATA_DIR: directory,
          HITCHLET_LOGTO_FILE: users.logto.configFile,
          HITCHLET_SECRET_KEY_FILE: keyFile,
          LOG_LEVEL: "silent",
        }),
        { storage, secrets },
      );
      try {
        const admin = {
          authorization: "Bearer " + users.adminToken,
          "idempotency-key": randomUUID(),
        };
        const tenant = { authorization: "Bearer " + users.consumerToken };
        const id = randomUUID();
        const url = "/v1/cloud-accounts/" + id;
        const credentials = {
          accessKeyId: "fixture-access-id",
          secretAccessKey: "fixture-access-secret",
        };
        const request = {
          provider: "aws",
          name: "Test AWS",
          version: 0,
          credentials,
        };
        expect(
          (
            await app.inject({
              method: "GET",
              url: "/v1/cloud-accounts",
              headers: tenant,
            })
          ).statusCode,
        ).toBe(403);
        expect(
          (
            await app.inject({
              method: "PUT",
              url,
              headers: tenant,
              payload: request,
            })
          ).statusCode,
        ).toBe(403);

        const created = await app.inject({
          method: "PUT",
          url,
          headers: admin,
          payload: request,
        });
        expect(created.statusCode).toBe(200);
        expect(created.json()).toEqual({
          id,
          name: request.name,
          provider: request.provider,
          version: 1,
        });
        const replayed = await app.inject({
          method: "PUT",
          url,
          headers: admin,
          payload: request,
        });
        expect(replayed.json()).toEqual(created.json());
        const old = await storage.get<{ credential_ref: string }>(
          "SELECT credential_ref FROM public_cloud_accounts WHERE id=?",
          [id],
        );
        expect(JSON.parse(await secrets.get(old!.credential_ref))).toEqual(
          credentials,
        );
        const encrypted = await readFile(
          join(directory, "secrets", old!.credential_ref.slice(7) + ".secret"),
        );
        expect(encrypted.includes(credentials.secretAccessKey)).toBe(false);

        const update = {
          provider: "aws",
          name: "Renamed AWS",
          version: 1,
          credentials: {
            ...credentials,
            secretAccessKey: "rotated-fixture-secret",
          },
        };
        const changed = await app.inject({
          method: "PUT",
          url,
          headers: admin,
          payload: update,
        });
        expect(changed.statusCode).toBe(200);
        expect(changed.json()).toEqual({
          id,
          provider: "aws",
          name: update.name,
          version: 2,
        });
        expect(
          (
            await app.inject({
              method: "PUT",
              url,
              headers: admin,
              payload: { ...update, name: "Stale" },
            })
          ).statusCode,
        ).toBe(409);
        expect(
          (
            await app.inject({
              method: "PUT",
              url,
              headers: admin,
              payload: { ...update, provider: "huawei", version: 2 },
            })
          ).statusCode,
        ).toBe(409);
        const current = await storage.get<{ credential_ref: string }>(
          "SELECT credential_ref FROM public_cloud_accounts WHERE id=?",
          [id],
        );
        expect(current!.credential_ref).not.toBe(old!.credential_ref);
        expect(JSON.parse(await secrets.get(current!.credential_ref))).toEqual(
          update.credentials,
        );
        const extra = [
          {
            provider: "azure",
            name: "Test Azure",
            credentials: {
              subscriptionId: randomUUID(),
              tenantId: randomUUID(),
              clientId: randomUUID(),
              clientSecret: "fixture-azure-secret",
            },
          },
          {
            provider: "google",
            name: "Test Google",
            credentials: {
              projectId: "fixture-target-project",
              serviceAccountKey: {
                type: "service_account",
                client_email:
                  "test@fixture-home-project.iam.gserviceaccount.com",
                private_key:
                  "-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----\n",
                token_uri: "https://unused.invalid/token",
              },
            },
          },
          {
            provider: "cloudflare",
            name: "Test Cloudflare",
            credentials: {
              accountId: "ab".repeat(16),
              apiToken: "fixture-cf-token",
            },
          },
        ] as const;
        for (const item of extra) {
          const newId = randomUUID();
          const accountUrl = "/v1/cloud-accounts/" + newId;
          const wrongCredential = await app.inject({
            method: "PUT",
            url: accountUrl,
            headers: admin,
            payload: {
              name: item.name,
              provider: item.provider,
              version: 0,
              credentials,
            },
          });
          expect(wrongCredential.statusCode).toBe(422);
          const saved = await app.inject({
            method: "PUT",
            url: accountUrl,
            headers: admin,
            payload: { ...item, version: 0 },
          });
          expect(saved.statusCode).toBe(200);
          expect(saved.json()).toEqual({
            id: newId,
            name: item.name,
            provider: item.provider,
            version: 1,
          });
          const protectedAccount = await storage.get<{
            credential_ref: string;
          }>("SELECT credential_ref FROM public_cloud_accounts WHERE id=?", [
            newId,
          ]);
          const savedCredential = JSON.parse(
            await secrets.get(protectedAccount!.credential_ref),
          );
          if (item.provider === "google") {
            expect(savedCredential).toMatchObject({
              projectId: item.credentials.projectId,
            });
            expect(savedCredential.serviceAccountKey).not.toHaveProperty(
              "token_uri",
            );
          } else {
            expect(savedCredential).toEqual(item.credentials);
          }
        }

        const list = await app.inject({
          method: "GET",
          url: "/v1/cloud-accounts",
          headers: admin,
        });
        expect(list.json()).toMatchObject({
          accounts: expect.arrayContaining([changed.json()]),
          credentialsAvailable: true,
          providers: [
            {
              id: "aws",
              available: false,
              resourceKind: "compute",
              credentialKind: "access-key",
            },
            {
              id: "alibaba",
              available: false,
              resourceKind: "compute",
              credentialKind: "access-key",
            },
            {
              id: "tencent",
              available: false,
              resourceKind: "compute",
              credentialKind: "access-key",
            },
            {
              id: "huawei",
              available: false,
              resourceKind: "compute",
              credentialKind: "access-key",
            },
            {
              id: "azure",
              available: false,
              resourceKind: "compute",
              credentialKind: "azure-service-principal",
            },
            {
              id: "google",
              available: false,
              resourceKind: "compute",
              credentialKind: "google-service-account",
            },
            {
              id: "cloudflare",
              available: false,
              resourceKind: "edge",
              credentialKind: "cloudflare-api-token",
            },
          ],
        });
        expect(list.json().accounts).toHaveLength(4);
        expect(list.body).not.toContain("fixture-");
        expect(list.body).not.toContain("secret:");

        const vmId = randomUUID();
        await storage.run(
          "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,?,'cloud','dedicated','linux','amd64',1,1)",
          [vmId, "Cloud VM"],
        );
        await storage.run(
          "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,1000,1024,256,1,1)",
          [randomUUID(), vmId],
        );
        await storage.run(
          "INSERT INTO public_cloud_machine_accounts(machine_id,cloud_account_id) VALUES(?,?)",
          [vmId, id],
        );
        const inventory = await app.inject({
          method: "GET",
          url: "/v1/machines",
          headers: admin,
        });
        expect(inventory.statusCode).toBe(200);
        expect(inventory.json()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              machineId: vmId,
              source: "cloud",
              cloudAccountId: id,
              dependencyTree: expect.arrayContaining([
                expect.objectContaining({
                  id: vmId,
                  runtime: { kind: "os", os: "linux", architecture: "amd64" },
                }),
              ]),
            }),
            expect.objectContaining({ source: "local", cloudAccountId: null }),
          ]),
        );
      } finally {
        await app.close();
      }
    } finally {
      await storage.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
