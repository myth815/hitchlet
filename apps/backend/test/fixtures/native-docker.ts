import { randomUUID } from "node:crypto";
import type { DirectDockerEvidence } from "@hitchlet/contracts/admin";
import type { Storage } from "@hitchlet/sqlite";

/**
 * Seeds a verified SSH Docker connection without invoking an external host during a fixture.
 * @param db - Test installation ledger.
 * @param evidence - Native probe evidence.
 * @param secret - Fixture secret reference.
 * @returns The connection and verification revision identifiers.
 */
export async function seedDockerConnection(
  db: Storage,
  evidence: DirectDockerEvidence,
  secret: string,
) {
  const connectionId = randomUUID();
  const revisionId = randomUUID();
  const runtimeId = randomUUID();
  const identity = randomUUID();
  const now = Date.now();
  await db.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,'docker','docker_engine',?,?)",
      params: [runtimeId, evidence.engineId, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,'docker',?,?,?)",
      params: [connectionId, runtimeId, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'ssh://docker.fixture:22',?,?,?,?,?,?,?)",
      params: [
        revisionId,
        connectionId,
        identity,
        secret,
        JSON.stringify({ transport: "ssh", attachment: { identity } }),
        runtimeId,
        now,
        JSON.stringify(evidence),
        now,
      ],
    },
    {
      kind: "run",
      sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
      params: [revisionId, connectionId],
    },
  ]);
  return { connectionId, connectionRevisionId: revisionId, identity };
}

/**
 * Binds the fixture connection's observed identity to its enrolled machine.
 * @param db - Test installation ledger.
 * @param identity - Identity in the verified SSH connection.
 * @param machineId - Machine accepting the connection.
 * @param operatorId - Registering administrator.
 */
export async function seedDockerHost(
  db: Storage,
  identity: string,
  machineId: string,
  operatorId: string,
): Promise<void> {
  await db.run(
    "INSERT INTO host_enrollments(id,operator_id,token_hash,expires_at_ms,host_identity,machine_id) VALUES(?,?,?, ?,?,?)",
    [
      identity,
      operatorId,
      randomUUID(),
      Date.now() + 60_000,
      identity,
      machineId,
    ],
  );
}
