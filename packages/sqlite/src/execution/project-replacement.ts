import { createHash } from "node:crypto";
import type { ProjectReplacement } from "@hitchlet/execution-contract";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { activeLeaseUseSql } from "../lease-access-read-store.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";

// Structural projection avoids making persistence depend on the execution worker.
export type ProjectAudit = Readonly<{
  operationId: string;
  operationVersion: number;
  controlVersion: number;
  epoch: number;
  token: string;
  allocationId: string;
  generation: number;
  ticketId: string | undefined;
  ticketVersion: number;
  integritySnapshot: unknown;
  project?: Readonly<{ nodeId: string }>;
}>;

type Snapshot = {
  container: string;
  details: string;
  endpoint: string;
  network: string;
};
const fullId = /^[a-f0-9]{64}$/;
function requireMatch(ok: unknown): asserts ok {
  if (!ok)
    throw new StorageError(
      "STORAGE_CAS_FAILED",
      "Project replacement ownership changed",
    );
}
function eligible(id: unknown): id is string {
  return typeof id === "string" && fullId.test(id);
}

// Keep the two canonical slots so release and cleanup see unknown POST outcomes.
// Archive the old pair only once, before either replacement can be submitted.
export async function replaceProject(
  db: Storage,
  claim: ProjectAudit,
  change: ProjectReplacement,
  now: number,
) {
  const {
    workloadId: cid,
    peerId,
    wireId,
    replacementId: id,
    newPeerId: p,
    newWireId: w,
    step,
  } = change;
  const {
    operationId,
    allocationId,
    ticketId,
    generation,
    integritySnapshot: snapshot,
  } = claim;
  const node = claim.project?.nodeId;
  requireMatch(
    node &&
      ticketId &&
      typeof snapshot === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id),
  );
  const ids = [cid, peerId, wireId];
  if (step !== "begin") {
    requireMatch(eligible(p));
    ids.push(p);
  } else requireMatch(p === undefined);
  if (step === "commit") {
    requireMatch(eligible(w));
    ids.push(w);
  } else requireMatch(w === undefined);
  requireMatch(ids.every(eligible) && new Set(ids).size === ids.length);
  const objects = JSON.parse(snapshot).objects;
  requireMatch(Array.isArray(objects));
  const index = objects.findIndex(
    (o) => o.kind === "container" && o.ownership === "owned" && o.id === cid,
  );
  requireMatch(
    index >= 0 &&
      objects.filter((o) => o.kind === "container" && o.ownership === "owned")
        .length === 1,
  );
  const original = objects[index].details;
  requireMatch(
    (original?.projectPeerId === undefined ||
      original.projectPeerId === peerId) &&
      (original?.projectWireId === undefined ||
        original.projectWireId === wireId),
  );
  const row = await db.get<Snapshot>(
    `SELECT json_extract(o.result_json,'$.createEffects.container') container,
      r.details_json details,m.endpoint_json endpoint,m.network_id network
     FROM operations o JOIN managed_resources r ON r.allocation_id=o.allocation_id AND r.generation=o.generation
     JOIN managed_network_members m ON m.ticket_id=?
     WHERE o.id=? AND o.allocation_id=? AND o.generation=? AND r.node_id=?
       AND r.kind='container' AND r.ownership='owned' AND r.provider_id=?`,
    [ticketId, operationId, allocationId, generation, node, cid],
  );
  requireMatch(row?.container && row.details && row.endpoint);
  const c = JSON.parse(row.container),
    d = JSON.parse(row.details);
  const peerName = "hitchlet-peer-" + cid,
    wireName = "hitchlet-wire-" + cid;
  requireMatch(
    c.state === "observed" && c.resourceId === cid && c.peer?.name === peerName,
  );
  const fingerprint = createHash("sha256").update(row.endpoint).digest("hex");
  const history = c.replacements ?? [];
  requireMatch(Array.isArray(history));
  if (step === "begin") {
    requireMatch(
      c.peer.state === "observed" &&
        c.peer.resourceId === peerId &&
        c.wire?.state === "observed" &&
        c.wire.resourceId === wireId &&
        c.wire.name === wireName &&
        d.projectPeerId === peerId &&
        d.projectWireId === wireId &&
        (!c.replacement || c.replacement.step === "commit") &&
        d.projectReplacementId === c.replacement?.id &&
        !history.some((old) => old.id === id),
    );
    c.replacements = [
      ...history,
      { id, peer: c.peer, wire: c.wire, atMs: now },
    ];
    c.replacement = { id, step, fingerprint, network: row.network };
    c.peer = {
      kind: "container",
      key: "container_peer",
      name: peerName,
      state: "unknown",
      requestedAtMs: now,
      replacementId: id,
    };
    delete c.wire;
    delete d.projectPeerId;
    delete d.projectWireId;
    d.projectReplacementId = id;
  } else {
    const last = history.at(-1);
    requireMatch(
      c.replacement?.id === id &&
        d.projectReplacementId === id &&
        c.replacement.fingerprint === fingerprint &&
        c.replacement.network === row.network &&
        last?.id === id &&
        last.peer.resourceId === peerId &&
        last.wire.resourceId === wireId &&
        !history.some((old) =>
          ids
            .slice(3)
            .some(
              (n) => n === old.peer.resourceId || n === old.wire.resourceId,
            ),
        ),
    );
    if (step === "peer") {
      requireMatch(
        c.replacement.step === "begin" &&
          c.peer.state === "unknown" &&
          !c.wire &&
          !d.projectPeerId,
      );
      Object.assign(c.peer, {
        state: "observed",
        resourceId: p,
        observedAtMs: now,
      });
      d.projectPeerId = p;
    } else {
      requireMatch(
        c.peer.state === "observed" &&
          c.peer.resourceId === p &&
          d.projectPeerId === p &&
          !d.projectWireId,
      );
      if (step === "wire") {
        requireMatch(c.replacement.step === "peer" && !c.wire);
        c.wire = {
          kind: "container",
          key: "container_wire",
          name: wireName,
          state: "unknown",
          requestedAtMs: now,
          replacementId: id,
        };
      } else {
        requireMatch(
          step === "commit" &&
            c.replacement.step === "wire" &&
            c.wire?.state === "unknown" &&
            c.wire.name === wireName,
        );
        Object.assign(c.wire, {
          state: "observed",
          resourceId: w,
          observedAtMs: now,
        });
        d.projectWireId = w;
      }
    }
    c.replacement.step = step;
  }

  // Recheck every snapshot and live authority after acquiring SQLite's write lock.
  const writes: Statement[] = [
    {
      kind: "run",
      expectChanges: 1,
      sql: `UPDATE operations SET result_json=json_set(result_json,'$.createEffects.container',json(?))
    WHERE id=? AND version=? AND owner_token=? AND controller_epoch=? AND control_version=?
      AND kind='allocation.provision' AND state='succeeded' AND allocation_id=? AND generation=?
      AND locked_until_ms>max(?,${sqliteCurrentTimeMs})
      AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
      AND json_extract(intent_json,'$.executionMode')='docker'
      AND json_extract(result_json,'$.integrity.state')='checking'
      AND json_extract(result_json,'$.createJournalVersion')=1
      AND json_extract(result_json,'$.createEffects.container')=?
      AND EXISTS(SELECT 1 FROM allocations a JOIN tickets t ON t.id=a.ticket_id
        JOIN leases l ON l.ticket_id=t.id AND l.allocation_id=a.id AND l.generation=a.generation
        JOIN managed_network_members m ON m.ticket_id=t.id JOIN managed_networks n ON n.id=m.network_id
        JOIN managed_resources r ON r.allocation_id=a.id AND r.generation=a.generation AND r.node_id=a.node_id
        WHERE a.id=operations.allocation_id AND a.generation=operations.generation AND a.node_id=?
          AND a.runtime_identity_id=operations.runtime_identity_id AND a.control_version=operations.control_version
          AND a.purpose='tenant' AND a.actual_resources_json=? AND t.id=? AND t.version=?
          AND ${activeLeaseUseSql} AND l.expires_at_ms>?
          AND r.kind='container' AND r.ownership='owned' AND r.provider_id=? AND r.observed_state='present'
          AND json_extract(r.ownership_json,'$.operationId')=operations.id
          AND json_extract(r.ownership_json,'$.allocationId')=a.id
          AND json_extract(r.ownership_json,'$.generation')=a.generation
          AND json_extract(r.ownership_json,'$.purpose')='tenant'
          AND json_extract(r.ownership_json,'$.controlVersion')=operations.control_version
          AND json_extract(r.ownership_json,'$.installationId')=(SELECT installation_id FROM installations WHERE singleton=1)
          AND json_extract(r.ownership_json,'$.runtimeIdentityId')=operations.runtime_identity_id
          AND json_extract(r.ownership_json,'$.connectionRevisionId')=operations.connection_revision_id
          AND n.id=? AND n.state='open' AND n.transport='endpoint' AND n.admission='project'
          AND m.state='attached' AND m.endpoint_json=? AND m.address=json_extract(m.endpoint_json,'$.address')
          AND json_extract(m.endpoint_json,'$.allocationId')=a.id AND json_extract(m.endpoint_json,'$.generation')=a.generation
          AND json_extract(m.endpoint_json,'$.nodeId')=a.node_id AND json_type(m.endpoint_json,'$.isolated')='object'
          AND json_extract(m.endpoint_json,'$.workloadId')=? AND json_extract(m.endpoint_json,'$.peerContainerId')=?
          AND json_extract(m.endpoint_json,'$.keyRemoved')=1 AND json_extract(m.endpoint_json,'$.publicKey')<>''
          AND json_extract(m.endpoint_json,'$.peerId')<>'' AND json_extract(m.endpoint_json,'$.fqdn')<>'')`,
      params: [
        JSON.stringify(c),
        operationId,
        claim.operationVersion,
        claim.token,
        claim.epoch,
        claim.controlVersion,
        allocationId,
        generation,
        now,
        row.container,
        node,
        snapshot,
        ticketId,
        claim.ticketVersion,
        now,
        cid,
        row.network,
        row.endpoint,
        cid,
        peerId,
      ],
    },
    {
      kind: "run",
      expectChanges: 1,
      sql: "UPDATE managed_resources SET details_json=? WHERE allocation_id=? AND generation=? AND node_id=? AND kind='container' AND ownership='owned' AND provider_id=? AND details_json=?",
      params: [
        JSON.stringify(d),
        allocationId,
        generation,
        node,
        cid,
        row.details,
      ],
    },
  ];
  if (step === "commit" && p && w) {
    const path = "$.objects[" + index + "].details";
    writes.push(
      {
        kind: "run",
        expectChanges: 1,
        sql: "UPDATE managed_network_members SET endpoint_json=json_set(endpoint_json,'$.peerContainerId',?) WHERE ticket_id=? AND endpoint_json=?",
        params: [p, ticketId, row.endpoint],
      },
      {
        kind: "run",
        expectChanges: 1,
        sql: "UPDATE allocations SET actual_resources_json=json_set(actual_resources_json,?,?,?,?,?,?),version=version+1,updated_at_ms=? WHERE id=? AND generation=? AND actual_resources_json=?",
        params: [
          path + ".projectPeerId",
          p,
          path + ".projectWireId",
          w,
          path + ".projectReplacementId",
          id,
          now,
          allocationId,
          generation,
          snapshot,
        ],
      },
    );
  }
  await db.batchTransaction(writes);
}
