import type { LeaseMemoryExpansionRequest } from "@hitchlet/contracts";
import {
  ApplicationError,
  conflict,
  notFound,
} from "@hitchlet/contracts/application-errors";
import {
  containerGroupFromRequirements,
  memoryExpansionEvidenceSchema,
  vmAllocationIdentitySchema,
} from "@hitchlet/contracts/internal";
import { StorageError, type Storage } from "../index.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { activeLeaseUseSql } from "../lease-access-read-store.js";
import { prepareMachineAdmission } from "../tickets/machine-admission.js";
import { consumerUsage } from "../tickets/consumer-usage.js";

type Command = LeaseMemoryExpansionRequest & {
  consumerId: string;
  ticketId: string;
};

const leaseFacts = `FROM tickets t JOIN leases l ON l.ticket_id=t.id
  JOIN allocations a ON a.id=l.allocation_id AND a.generation=l.generation
  JOIN nodes n ON n.id=a.node_id
  JOIN image_artifacts art ON art.id=a.image_artifact_id
  JOIN consumers owner ON owner.id=t.consumer_id
  JOIN capacity_claims c ON c.allocation_id=a.id AND c.pool_id=n.pool_id
    AND c.component='combined' AND c.state='committed'
  WHERE t.id=? AND t.consumer_id=? AND l.id=? AND l.generation=?
    AND n.backend_kind='docker' AND json_extract(n.config_json,'$.executionMode')='docker'
    AND a.purpose='tenant' AND owner.status='active' AND ${activeLeaseUseSql}`;

function leaseParameters(command: Command) {
  return [
    command.ticketId,
    command.consumerId,
    command.leaseId,
    command.generation,
  ];
}

/** Reserves memory before raising Docker's limit, without editing the frozen ticket. */
export class SQLiteLeaseMemory {
  constructor(private readonly db: Storage) {}

  async read(command: Command) {
    const row = await this.db.get<{
      allocation: string;
      machine: string;
      node: string;
      claim: string;
      claimVersion: bigint;
      charged: bigint;
      controlVersion: bigint;
      initial: bigint;
      ceiling: bigint | null;
      evidence: string | null;
      requirements: string;
    }>(
      `SELECT a.id AS allocation,a.machine_id AS machine,a.node_id AS node,
        c.id AS claim,c.version AS claimVersion,c.memory_mib AS charged,
        a.control_version AS controlVersion,
        json_extract(a.resource_contract_json,'$.limit.memoryMiB') AS initial,
        json_extract(a.resource_contract_json,'$.memoryCeilingMiB') AS ceiling,
        json_extract(a.actual_resources_json,'$.memoryExpansion') AS evidence,
        art.requirements_json AS requirements
        ${leaseFacts}`,
      leaseParameters(command),
    );
    if (!row) throw notFound();
    const initialMiB = Number(row.initial);
    const evidence = memoryExpansionEvidenceSchema.parse(
      row.evidence === null
        ? { initialMiB, confirmedMiB: initialMiB, pendingMiB: null }
        : JSON.parse(row.evidence),
    );
    const ceiling = Number(row.ceiling ?? row.initial);
    if (
      evidence.initialMiB !== initialMiB ||
      (evidence.pendingMiB ?? evidence.confirmedMiB) !== Number(row.charged) ||
      Number(row.charged) > ceiling
    )
      throw conflict();
    const group = containerGroupFromRequirements(JSON.parse(row.requirements));
    return {
      ...row,
      ...evidence,
      ceiling,
      gatewayMemoryMiB: group?.gateway.resources.memoryMiB ?? 0,
    };
  }

  /** Resolves the completed create operation and its original native ownership. */
  async target(allocationId: string, controlVersion: bigint) {
    const row = await this.db.get<{
      identity: string;
      contractHash: string;
      nativeIds: string;
    }>(
      `SELECT json_object(
          'installationId',i.installation_id,'allocationId',a.id,'generation',a.generation,
          'controlVersion',a.control_version,'operationId',o.id,'purpose',a.purpose,
          'runtimeIdentityId',a.runtime_identity_id,'connectionRevisionId',o.connection_revision_id
        ) AS identity, res.contract_hash AS contractHash,
        (SELECT json_group_array(provider_id ORDER BY provider_id) FROM managed_resources m
          WHERE m.allocation_id=a.id AND m.generation=a.generation AND m.node_id=a.node_id
            AND m.kind='container' AND m.ownership='owned' AND m.observed_state='present') AS nativeIds
        FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
          AND o.control_version=a.control_version AND o.kind='allocation.provision' AND o.state='succeeded'
        JOIN resolved_provision_contracts res ON res.id=a.resolved_provision_contract_id AND res.node_id=a.node_id
        JOIN installations i ON i.singleton=1
        WHERE a.id=? AND a.control_version=? AND a.purpose='tenant'
          AND a.desired_state='present' AND a.cleanup_status='running'`,
      [allocationId, controlVersion],
    );
    if (!row) throw notFound();
    const nativeIds: unknown = JSON.parse(row.nativeIds);
    if (
      !Array.isArray(nativeIds) ||
      !nativeIds.length ||
      !nativeIds.every(
        (id): id is string =>
          typeof id === "string" && /^[a-f0-9]{64}$/u.test(id),
      )
    )
      throw notFound();
    return {
      identity: vmAllocationIdentitySchema.parse(JSON.parse(row.identity)),
      contractHash: row.contractHash,
      nativeIds,
    };
  }

  async reserve(command: Command) {
    const current = await this.read(command);
    if (command.memoryMiB <= current.confirmedMiB) return current;
    if (current.pendingMiB !== null) {
      if (current.pendingMiB !== command.memoryMiB)
        throw conflict("memory_expansion_in_progress");
      return current;
    }
    if (command.memoryMiB > current.ceiling)
      throw conflict("memory_ceiling_exceeded");

    const delta = command.memoryMiB - current.confirmedMiB;
    const now = Date.now();
    const evidence = memoryExpansionEvidenceSchema.parse({
      initialMiB: current.initialMiB,
      confirmedMiB: current.confirmedMiB,
      pendingMiB: command.memoryMiB,
    });
    try {
      const fence = await prepareMachineAdmission(
        this.db,
        current.machine,
        current.node,
        { cpuMillis: 0, memoryMiB: delta, scratchMiB: 0 },
        now,
        "memory_expansion",
      );
      await this.db.batchTransaction([
        fence,
        {
          kind: "run",
          // The current provision audit owns its readback snapshot until it finishes.
          sql: `UPDATE capacity_claims SET memory_mib=?,version=version+1,updated_at_ms=?
            WHERE id=? AND version=? AND state='committed' AND EXISTS(
              SELECT 1 ${leaseFacts} AND c.id=? AND a.control_version=?
                AND ${consumerUsage("memory_mib")} + ? <= json_extract(owner.quota_json,'$.maxResources.memoryMiB')
                AND NOT EXISTS(SELECT 1 FROM operations audit WHERE audit.allocation_id=a.id
                  AND audit.kind='allocation.provision' AND audit.owner_token IS NOT NULL
                  AND audit.locked_until_ms>${sqliteCurrentTimeMs})
            )`,
          params: [
            command.memoryMiB,
            now,
            current.claim,
            current.claimVersion,
            ...leaseParameters(command),
            current.claim,
            current.controlVersion,
            command.consumerId,
            delta,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE allocations SET actual_resources_json=json_set(actual_resources_json,'$.memoryExpansion',json(?)),
            version=version+1,updated_at_ms=? WHERE id=? AND control_version=? AND actual_resources_json IS NOT NULL`,
          params: [
            JSON.stringify(evidence),
            now,
            current.allocation,
            current.controlVersion,
          ],
          expectChanges: 1,
        },
      ]);
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        throw new ApplicationError("memory_capacity_unavailable");
      throw error;
    }
    return { ...current, ...evidence, charged: BigInt(command.memoryMiB) };
  }

  async confirm(command: Command, allocation: string) {
    const result = await this.db.run(
      `UPDATE allocations
        SET actual_resources_json=json_set(actual_resources_json,
          '$.memoryExpansion.confirmedMiB',?,'$.memoryExpansion.pendingMiB',NULL),
          version=version+1,updated_at_ms=${sqliteCurrentTimeMs}
        WHERE id=? AND json_extract(actual_resources_json,'$.memoryExpansion.pendingMiB')=?
          AND id IN (SELECT a.id ${leaseFacts})`,
      [
        command.memoryMiB,
        allocation,
        command.memoryMiB,
        ...leaseParameters(command),
      ],
    );
    if (result.changes !== 1n) throw conflict();
  }
}
