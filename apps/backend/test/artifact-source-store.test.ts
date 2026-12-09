import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { SQLiteArtifactSourceStore } from "@hitchlet/sqlite/images";
import type { ArtifactSourceRecord } from "@hitchlet/images";
import type { SourceArtifact } from "@hitchlet/contracts";

const artifact: SourceArtifact = {
    sourceId: "ghcr",
    kind: "tool-pack",
    repository: "hitchlet/test-pack",
    reference: "1.0.0",
    digest: "sha256:" + "a".repeat(64),
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    sizeBytes: 128,
};

test("source registration is idempotent and fenced by the source version", checkRegistrationFence);

/** Exercises registry readback racing a concurrent source edit. */
async function checkRegistrationFence(): Promise<void>
{
    const temporary: string = await mkdtemp(join(tmpdir(), "hitchlet-source-"));
    let db: Storage | undefined;
    try
    {
        db = await openStorage(temporary);
        const store: SQLiteArtifactSourceStore = new SQLiteArtifactSourceStore(db);
        expect(await store.register(artifact, 0)).toEqual(artifact);
        const record: ArtifactSourceRecord = {
            source: {
                id: "ghcr", name: "GHCR", origin: "https://ghcr.io",
                cacheOrigin: "http://127.0.0.1:4000", hasCredential: false, version: 1,
            },
            credentialRef: null,
        };
        expect(await store.save(record, 0)).toBe(true);
        expect(await store.save(record, 0)).toBe(false);
        expect(await store.register({ ...artifact, digest: "sha256:" + "b".repeat(64) }, 0)).toBeUndefined();
        expect(await store.register(artifact, 1)).toEqual(artifact);
        expect(await store.listArtifacts()).toEqual([artifact]);
        const metadata = { name: "Probe", version: "1.0.0", architectures: ["arm64"], description: "Cache verification" };
        expect(await store.register(artifact, 1, metadata)).toEqual(artifact);
        const pinned: SourceArtifact = { ...artifact, reference: artifact.digest };
        expect(await store.register(pinned, 1)).toEqual(pinned);
        await db.close();
        db = await openStorage(temporary);
        const reopened: SQLiteArtifactSourceStore = new SQLiteArtifactSourceStore(db);
        expect(await reopened.listArtifacts()).toEqual([pinned]);
        expect(await reopened.listArtifacts(true)).toEqual([{ ...pinned, metadata }]);
        expect(await reopened.find("ghcr")).toEqual(record);
    }
    finally
    {
        await db?.close();
        await rm(temporary, { recursive: true, force: true });
    }
}
