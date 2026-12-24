import {
  CleanupProofQuerySchema,
  TicketCleanupProofSchema,
  ReadyInventoryQuerySchema,
  TicketReadyInventorySchema,
} from "@hitchlet/contracts";
import type {
  CleanupProofQuery,
  Id,
  ReadyInventoryQuery,
  TicketCleanupProof,
  TicketEvidenceClient,
  TicketReadyInventory,
} from "@hitchlet/contracts/public";
import { readRequest } from "./request.js";
import { parseResponse } from "./response.js";
import { ComputeClientError, HttpTransport, queryString } from "./transport.js";

/** Delivery inventory and cleanup evidence actions for one owned allocation. */
export interface TicketEvidenceActions {
  readyInventory: TicketEvidenceClient["readyInventory"];
  cleanupProof: TicketEvidenceClient["cleanupProof"];
}

/**
 * Bind evidence reads to the authenticated transport.
 * @param http - Transport shared with the other Ticket capabilities.
 * @returns Verified delivery and cleanup evidence actions.
 */
export function ticketEvidence(http: HttpTransport): TicketEvidenceActions {
  return {
    /** Own active lease only; no command key, lifecycle mutation or native side effect. */
    readyInventory: async (
      ticketId: Id,
      query: ReadyInventoryQuery,
    ): Promise<TicketReadyInventory> => {
      const input = readRequest(ReadyInventoryQuerySchema, query);
      return http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/ready-inventory${queryString({ leaseId: input.leaseId, generation: input.generation, ...input.expected })}`,
        "GET",
        undefined,
        (value) => {
          const result = parseResponse(TicketReadyInventorySchema, value);
          const matches = {
            allocationId: result.allocationId,
            controlVersion: result.controlVersion,
            manifestId: result.manifest.id,
            manifestHash: result.manifest.hash,
          };
          if (
            result.ticketId !== ticketId ||
            result.leaseId !== input.leaseId ||
            result.generation !== input.generation ||
            Object.entries(input.expected ?? {}).some(
              ([key, value]) => matches[key as keyof typeof matches] !== value,
            )
          )
            throw new ComputeClientError({
              code: "INVALID_RESPONSE",
              message:
                "Ready inventory does not match the requested ticket, lease, generation or expected manifest.",
            });
          return result;
        },
        { ticketId },
      );
    },

    /** Read only the authenticated owner's completed cleanup evidence. Not a
     * release, retry, stop acknowledgement or a whole-scope write-safety proof. */
    cleanupProof: async (
      ticketId: Id,
      query: CleanupProofQuery,
    ): Promise<TicketCleanupProof> => {
      const input = readRequest(CleanupProofQuerySchema, query);
      return http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/cleanup-proof${queryString({ leaseId: input.leaseId, generation: input.generation, ...input.expected })}`,
        "GET",
        undefined,
        (value: unknown): TicketCleanupProof => {
          const result: TicketCleanupProof = parseResponse(
            TicketCleanupProofSchema,
            value,
          );
          const manifest =
            result.version === "1.0" ? result.manifest : result.cleanupManifest;
          const matches = {
            allocationId: result.allocationId,
            cleanupOperationId: result.cleanupOperationId,
            cleanupControlVersion: result.cleanupControlVersion,
            manifestId: manifest.id,
            manifestHash: manifest.hash,
          };
          if (
            result.ticketId !== ticketId ||
            result.leaseId !== input.leaseId ||
            result.generation !== input.generation ||
            Object.entries(input.expected ?? {}).some(
              ([key, expected]) =>
                matches[key as keyof typeof matches] !== expected,
            )
          ) {
            throw new ComputeClientError({
              code: "INVALID_RESPONSE",
              message:
                "Cleanup proof does not match the requested ticket, lease, generation or expected cleanup.",
              recovery: { ticketId },
            });
          }
          return result;
        },
        { ticketId },
      );
    },
  };
}
