import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { encodeEd25519OpenSshKey as encodeKeyPair } from "@hitchlet/access";
import ssh2 from "ssh2";
import { StorageError, type Storage } from "../index.js";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import type { SecretStore } from "@hitchlet/identity/secrets";

type Row = Record<string, string | number | bigint | null>;
const { utils: sshUtils } = ssh2;

/** Versioned AES secret reference for a single allocation's generated SSH key. */
export class SQLiteAccessMaterialStore {
  constructor(
    private readonly db: Storage,
    private readonly secrets: Pick<SecretStore, "get" | "put"> &
      Partial<Pick<SecretStore, "remove">>,
    private readonly now = Date.now,
  ) {}

  async getOrCreate(allocationId: string) {
    const { value, ref } = await this.getOrCreateSecret(allocationId, () => {
      const key = encodeEd25519OpenSshKey(
        generateKeyPairSync("ed25519").privateKey,
      );
      material(key, "pending");
      return key;
    });
    return material(value, ref);
  }

  async getOrCreateVnc(allocationId: string) {
    const { value, ref } = await this.getOrCreateSecret(allocationId, () =>
      randomBytes(6).toString("base64url"),
    );
    if (!/^[A-Za-z0-9_-]{8}$/.test(value))
      throw new Error("Stored allocation password is not valid VNC material");
    return { password: value, secretRef: ref };
  }

  async retireVnc({ identity, cleanupAuthorization }: ProvisionPlan) {
    if (!cleanupAuthorization || !this.secrets.remove)
      throw new Error(
        "VNC credential retirement requires the original cleanup claim",
      );
    const { cleanupOperationId, ownerToken, operationVersion } =
      cleanupAuthorization;
    const row = await this.db.get<{ ref: string | null }>(
      `SELECT a.access_secret_ref AS ref FROM operations o
        JOIN allocations a ON a.id=o.allocation_id AND a.generation=o.generation AND a.control_version=o.control_version
        WHERE a.id=? AND a.generation=? AND a.control_version=? AND a.desired_state='absent'
          AND o.id=? AND o.kind='allocation.cleanup' AND o.state='running' AND o.owner_token=? AND o.version=?
          AND o.locked_until_ms>? AND o.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
      [
        identity.allocationId,
        identity.generation,
        identity.controlVersion,
        cleanupOperationId,
        ownerToken,
        operationVersion,
        this.now(),
      ],
    );
    if (!row)
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "VNC credential cleanup claim changed",
      );
    if (row.ref === null) return;
    await this.secrets.remove(row.ref);
    return row.ref;
  }

  private async getOrCreateSecret(
    allocationId: string,
    generate: () => string,
  ) {
    const current = await this.db.get<Row>(
      "SELECT access_secret_ref FROM allocations WHERE id=? AND purpose IN ('tenant','validation') AND desired_state='present'",
      [allocationId],
    );
    if (!current) throw new Error("Access material allocation is not active");
    if (typeof current.access_secret_ref === "string") {
      return {
        value: await this.secrets.get(current.access_secret_ref),
        ref: current.access_secret_ref,
      };
    }
    const value = generate();
    const ref = await this.secrets.put(value);
    const result = await this.db.run(
      "UPDATE allocations SET access_secret_ref=?,version=version+1,updated_at_ms=? WHERE id=? AND desired_state='present' AND access_secret_ref IS NULL",
      [ref, this.now(), allocationId],
    );
    if (result.changes === 1n) return { value, ref };
    await this.secrets.remove?.(ref);
    const winner = await this.db.get<Row>(
      "SELECT access_secret_ref FROM allocations WHERE id=? AND desired_state='present'",
      [allocationId],
    );
    if (!winner || typeof winner.access_secret_ref !== "string")
      throw new Error(
        "Access material CAS failed without a recoverable winner",
      );
    return {
      value: await this.secrets.get(winner.access_secret_ref),
      ref: winner.access_secret_ref,
    };
  }

  async readExisting(allocationId: string) {
    const current = await this.db.get<Row>(
      "SELECT access_secret_ref FROM allocations WHERE id=? AND purpose IN ('tenant','validation')",
      [allocationId],
    );
    if (!current || typeof current.access_secret_ref !== "string")
      throw new Error("Existing access material is missing");
    const privateKey = await this.secrets.get(current.access_secret_ref);
    return material(privateKey, current.access_secret_ref);
  }

  async read(secretRef: string) {
    return this.secrets.get(secretRef);
  }
}

/** Encodes only the private PEM persisted by the allocation secret store. */
export function encodeEd25519OpenSshKey(key: KeyObject): string {
  return encodeKeyPair(key).privateKey;
}

function material(privateKey: string, secretRef: string) {
  const parsed = sshUtils.parseKey(privateKey);
  if (
    parsed instanceof Error ||
    !parsed.isPrivateKey() ||
    parsed.type !== "ssh-ed25519"
  )
    throw new Error(
      "Stored access key is not a valid OpenSSH Ed25519 private key",
    );
  // ssh2 returns the SSH wire-format blob here (uint32 length + key type +
  // fields), not the textual authorized_keys representation.
  const publicBlob = parsed.getPublicSSH();
  const typeLength = publicBlob.readUInt32BE(0);
  const type = publicBlob.subarray(4, 4 + typeLength).toString("ascii");
  const encoded = publicBlob.toString("base64");
  if (type !== "ssh-ed25519" || publicBlob.length < 4 + typeLength)
    throw new Error(
      "Generated access key has an invalid OpenSSH public encoding",
    );
  const publicKey = `${type} ${encoded} hitchlet`;
  const fingerprint = `SHA256:${createHash("sha256").update(publicBlob).digest("base64").replace(/=+$/, "")}`;
  return { privateKey, publicKey, fingerprint, secretRef };
}
