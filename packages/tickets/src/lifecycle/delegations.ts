import {
  PreparedTicketDelegationSchema,
  type PreparedTicketDelegation,
  type TicketDelegationDirectory,
  type TicketDelegationEntry,
  type TicketDelegationRequest,
} from "@hitchlet/contracts";
import type { TicketDelegationOutcome } from "@hitchlet/contracts/internal";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { AcquireResult, TicketApplication } from "@hitchlet/contracts/ticket-admission";
import type { TicketEndOperations } from "@hitchlet/contracts/ticket-operations";
import { delegationAdmissionKeyPrefix, fingerprintCommand } from "./command-content.js";

/** Authorizes Ticket delegation while reusing the same application and termination use cases. */
export class TicketDelegations
{
    /**
     * Composes delegation over the ordinary application and return operations.
     * @param directory - Ownership, receipt and direct-child facts.
     * @param applications - Normal Ticket application operation.
     * @param endings - Normal resource termination operation.
     */
    public constructor(
        private readonly directory: TicketDelegationDirectory,
        private readonly applications: Pick<TicketApplication, "acquire">,
        private readonly endings: Pick<TicketEndOperations, "cancel">,
    )
    {}

    /**
     * Grants one child under an authenticated parent with the original request key.
     * @param issuerId - Authenticated parent holder.
     * @param parentTicketId - Original parent Ticket.
     * @param requestKey - Caller key scoped to this issuer and parent.
     * @param grant - Recipient and independent environment request.
     * @param replayOnly - A disabled issuer may recover an existing successful grant.
     * @returns Only the committed child identity and replay status.
     */
    public async grant(
        issuerId: string,
        parentTicketId: string,
        requestKey: string,
        grant: TicketDelegationRequest,
        replayOnly: boolean = false,
    ): Promise<TicketDelegationOutcome>
    {
        const prepared: PreparedTicketDelegation = PreparedTicketDelegationSchema.parse({
            parentTicketId,
            idempotencyKey: requestKey,
            request: grant,
        });
        const { recipientId, request }: TicketDelegationRequest = prepared.request;
        const key: string = prepared.idempotencyKey;
        await this.assertParent(issuerId, parentTicketId);
        if (recipientId === issuerId || request.access?.clientPublicKey !== undefined)
        {
            throw new ApplicationError("invalid_request");
        }

        const requestHash: string = fingerprintCommand(prepared.request);
        const prior: TicketDelegationOutcome | undefined = await this.replay(issuerId, parentTicketId, key, requestHash);
        if (prior)
        {
            return prior;
        }
        if (replayOnly)
        {
            throw new ApplicationError("forbidden");
        }
        const storageKey: string = delegationAdmissionKeyPrefix + fingerprintCommand([issuerId, parentTicketId, key]);
        const recipientEligible: boolean = await this.directory.isRecipientEligible(recipientId);
        try
        {
            const accepted: AcquireResult = await this.applications.acquire(recipientId, storageKey, request, {
                automaticLease: true,
                replayOnly: !recipientEligible,
                delegation: { issuerId, parentTicketId, requestKey: key, requestHash },
            });
            const committed: Awaited<ReturnType<TicketDelegationDirectory["grantReceipt"]>> = await this.directory.grantReceipt(parentTicketId, issuerId, key);
            if (!committed || committed.ticketId !== accepted.ticketId || committed.requestHash !== requestHash)
            {
                throw new ApplicationError("conflict");
            }
            return { parentTicketId, ticketId: committed.ticketId, replayed: accepted.replayed };
        }
        catch (error: unknown)
        {
            const recovered: TicketDelegationOutcome | undefined = await this.replay(issuerId, parentTicketId, key, requestHash);
            if (recovered)
            {
                return recovered;
            }
            throw error;
        }
    }

    /**
     * Lists relationships issued by the current parent holder.
     * @param issuerId - Authenticated parent holder.
     * @param parentTicketId - Original parent Ticket.
     * @returns Direct child relationships and current phases.
     */
    public async list(issuerId: string, parentTicketId: string): Promise<readonly TicketDelegationEntry[]>
    {
        await this.assertParent(issuerId, parentTicketId);
        return this.directory.issuedChildren(parentTicketId, issuerId);
    }

    /**
     * Recalls a direct grant. The normal Ticket return workflow drains its descendants.
     * @param issuerId - Authenticated grant issuer.
     * @param parentTicketId - Original parent Ticket.
     * @param ticketId - Direct child created under the parent.
     * @param requestId - HTTP request identity used by the existing audit trail.
     * @returns The latest child phase after requesting recall.
     */
    public async recall(
        issuerId: string,
        parentTicketId: string,
        ticketId: string,
        requestId: string,
    ): Promise<TicketDelegationEntry>
    {
        await this.assertParent(issuerId, parentTicketId);
        const [child]: readonly TicketDelegationEntry[] = await this.directory.issuedChildren(parentTicketId, issuerId, ticketId);
        if (!child)
        {
            throw new ApplicationError("not_found");
        }
        if (child.phase === "released" || child.phase === "releasing")
        {
            return child;
        }
        try
        {
            await this.endings.cancel(ticketId, child.recipientId, "admin_revoke", {
                audit: { kind: "delegation_recall", actorId: issuerId, requestId, reason: "ticket_delegation_recalled" },
            });
        }
        catch (error: unknown)
        {
            const [current]: readonly TicketDelegationEntry[] = await this.directory.issuedChildren(parentTicketId, issuerId, ticketId);
            if (current?.phase === "released" || current?.phase === "releasing")
            {
                return current;
            }
            throw error;
        }
        const [current]: readonly TicketDelegationEntry[] = await this.directory.issuedChildren(parentTicketId, issuerId, ticketId);
        if (!current)
        {
            throw new ApplicationError("not_found");
        }
        return current;
    }

    /**
     * Enforces the parent's issuer boundary for all delegation operations.
     * @param issuerId - Authenticated consumer.
     * @param parentTicketId - Parent Ticket requested by the consumer.
     */
    private async assertParent(issuerId: string, parentTicketId: string): Promise<void>
    {
        if (!(await this.directory.ownsParent(parentTicketId, issuerId)))
        {
            throw new ApplicationError("not_found");
        }
    }

    /**
     * Returns the original child or rejects a reused key bound to another request.
     * @param issuerId - Original issuing consumer.
     * @param parentTicketId - Original parent Ticket.
     * @param requestKey - Original caller key.
     * @param requestHash - Fingerprint of exact recipient and requirements.
     * @returns A receipt only if a matching original grant was committed.
     */
    private async replay(
        issuerId: string,
        parentTicketId: string,
        requestKey: string,
        requestHash: string,
    ): Promise<TicketDelegationOutcome | undefined>
    {
        const prior: Awaited<ReturnType<TicketDelegationDirectory["grantReceipt"]>> = await this.directory.grantReceipt(parentTicketId, issuerId, requestKey);
        if (!prior)
        {
            return undefined;
        }
        if (prior.requestHash !== requestHash)
        {
            throw new ApplicationError("idempotency_key_reused");
        }
        return { parentTicketId, ticketId: prior.ticketId, replayed: true };
    }
}
