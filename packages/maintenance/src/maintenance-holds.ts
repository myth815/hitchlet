import { MaintenanceHoldInputSchema, type MaintenanceHoldReceipt } from "@hitchlet/contracts/admin";
import { ApplicationError, AuthFailure } from "@hitchlet/contracts/application-errors";
import { PowerExecutionLifecycle, type PowerMaintenanceHoldReleaseEffect } from "./power/power-execution.js";

/** Authenticated consumer acting on a collaborator maintenance hold. */
export interface HoldActor
{
    /** Authorized consumer identity. */
    readonly consumerId: string;
    /** Application scopes granted to the actor. */
    readonly scopes: readonly string[];
}

/** Identifies a hold claimed by an actor on a particular machine. */
interface HoldActorCommand
{
    /** Target machine identity. */
    readonly machineId: string;
    /** Original maintenance hold identity. */
    readonly holdId: string;
    /** Authenticated actor requesting the change. */
    readonly actor: HoldActor;
}

/** Original maintenance hold request with its body still to validate. */
interface AcquireHoldCommand extends HoldActorCommand
{
    /** Candidate reason and request body. */
    readonly body: unknown;
}

/** Original request identity used for the acquire audit receipt. */
interface AcquireHoldRequest extends AcquireHoldCommand
{
    /** Request identity recorded with the new hold. */
    readonly requestId: string;
}

/** Owner request to release an existing maintenance hold. */
interface ReleaseHoldRequest extends HoldActorCommand
{
    /** Request identity recorded with the release. */
    readonly requestId: string;
}

/** Original acquire intent for a maintenance hold. */
export interface HoldAcquireWrite
{
    /** Original maintenance hold identity. */
    readonly holdId: string;
    /** Target machine identity. */
    readonly machineId: string;
    /** Holder identity proved at the application boundary. */
    readonly consumerId: string;
    /** Request identity associated with the audit receipt. */
    readonly requestId: string;
    /** Validated reason for the hold. */
    readonly reason: string;
    /** Trusted Controller time in epoch milliseconds. */
    readonly now: number;
}

/** Original release intent with the power state change linked to the hold. */
export interface HoldReleaseWrite
{
    /** Original maintenance hold identity. */
    readonly holdId: string;
    /** Machine that held the maintenance reservation. */
    readonly machineId: string;
    /** Owner releasing the existing hold. */
    readonly consumerId: string;
    /** Request identity associated with the audit receipt. */
    readonly requestId: string;
    /** Trusted Controller time in epoch milliseconds. */
    readonly now: number;
    /** Discarded idle power decision associated with the release. */
    readonly invalidation: PowerMaintenanceHoldReleaseEffect;
}

/** Facts and atomic operations required by the maintenance hold lifecycle. */
export interface MaintenanceHoldStore
{
    /**
     * Reads a maintenance hold's current receipt.
     * @param id - Existing hold identity.
     * @returns Current receipt when available.
     */
    get(id: string): Promise<MaintenanceHoldReceipt | undefined>;

    /**
     * Checks whether the actor may create maintenance holds on the machine.
     * @param consumerId - Authenticated consumer identity.
     * @param machineId - Machine to check.
     * @returns Whether the current grant includes the machine.
     */
    hasMachineGrant(consumerId: string, machineId: string): Promise<boolean>;

    /**
     * Lists this actor's active maintenance holds on the machine.
     * @param machineId - Selected machine identity.
     * @param consumerId - Authenticated consumer identity.
     * @returns Active maintenance holds in issuance order.
     */
    list(machineId: string, consumerId: string): Promise<readonly MaintenanceHoldReceipt[]>;

    /**
     * Creates the hold and audit receipt under the current authorization and machine state.
     * @param input - Confirmed acquire intent.
     */
    acquire(input: HoldAcquireWrite): Promise<void>;

    /**
     * Releases a hold and updates the power decision in the same commit.
     * @param input - Confirmed release intent associated with a power change.
     */
    release(input: HoldReleaseWrite): Promise<void>;
}

/** Manages owner-bound collaborator maintenance holds and their original receipts. */
export class MaintenanceHoldService
{
    /** Coordinates the power effect committed with a hold release. */
    private readonly lifecycle: PowerExecutionLifecycle = new PowerExecutionLifecycle();

    /**
     * Sets up maintenance hold operations with the existing power lifecycle.
     * @param store - Read facts and atomic persistence for maintenance holds.
     * @param now - Controller clock in epoch milliseconds.
     */
    public constructor(private readonly store: MaintenanceHoldStore, private readonly now: () => number = Date.now)
    {
    }

    /**
     * Authorizes the original request and checks that its identity can be reused.
     * @param input - Actor, machine, hold identity and the proposed hold reason.
     */
    public async authorizeAcquire(input: AcquireHoldCommand): Promise<void>
    {
        this.requireScope(input.actor, "tickets:write");
        const reason: string = MaintenanceHoldInputSchema.parse(input.body).reason;
        const prior: MaintenanceHoldReceipt | undefined = await this.store.get(input.holdId);
        if (!prior)
        {
            await this.requireMachineGrant(input.actor, input.machineId);
            return;
        }
        if (!this.matchesAcquire(prior, input, reason))
        {
            throw new ApplicationError("conflict");
        }
    }

    /**
     * Authorizes hold release for its original owner.
     * @param input - Authenticated actor and selected hold.
     */
    public async authorizeRelease(input: HoldActorCommand): Promise<void>
    {
        this.requireScope(input.actor, "tickets:write");
        await this.readOwned(input);
    }

    /**
     * Lists an actor's active holds on an accessible machine.
     * @param machineId - Machine selected by the actor.
     * @param actor - Authenticated actor.
     * @returns The actor's active maintenance holds.
     */
    public async list(machineId: string, actor: HoldActor): Promise<readonly MaintenanceHoldReceipt[]>
    {
        this.requireScope(actor, "tickets:read");
        await this.requireMachineGrant(actor, machineId);
        return this.store.list(machineId, actor.consumerId);
    }

    /**
     * Reads the current receipt owned by the actor.
     * @param machineId - Machine named by the actor.
     * @param holdId - Requested hold identity.
     * @param actor - Authenticated actor.
     * @returns The original maintenance hold receipt.
     */
    public async get(machineId: string, holdId: string, actor: HoldActor): Promise<MaintenanceHoldReceipt>
    {
        this.requireScope(actor, "tickets:read");
        return this.readOwned({ machineId, holdId, actor });
    }

    /**
     * Creates one maintenance hold or returns the matching original receipt.
     * @param input - Original identity, reason, actor and audit request.
     * @returns The committed hold receipt.
     */
    public async acquire(input: AcquireHoldRequest): Promise<MaintenanceHoldReceipt>
    {
        const reason: string = MaintenanceHoldInputSchema.parse(input.body).reason;
        await this.authorizeAcquire(input);
        const prior: MaintenanceHoldReceipt | undefined = await this.store.get(input.holdId);
        if (prior)
        {
            if (!this.matchesAcquire(prior, input, reason))
            {
                throw new ApplicationError("conflict");
            }
            return prior;
        }
        try
        {
            await this.store.acquire({
                holdId: input.holdId,
                machineId: input.machineId,
                consumerId: input.actor.consumerId,
                requestId: input.requestId,
                reason,
                now: this.now(),
            });
        }
        catch (error)
        {
            const raced: MaintenanceHoldReceipt | undefined = await this.store.get(input.holdId);
            if (raced && this.matchesAcquire(raced, input, reason))
            {
                return raced;
            }
            throw error;
        }
        return this.readCommitted(input.holdId);
    }

    /**
     * Releases the original hold and cancels the invalid idle power decision.
     * @param input - Original hold and authenticated owner, with the audit request ID.
     * @returns The released hold receipt.
     */
    public async release(input: ReleaseHoldRequest): Promise<MaintenanceHoldReceipt>
    {
        await this.authorizeRelease(input);
        const row: MaintenanceHoldReceipt = await this.readOwned(input);
        if (row.releasedAtMs !== null)
        {
            return row;
        }
        const now: number = this.now();
        const invalidation: PowerMaintenanceHoldReleaseEffect = this.lifecycle.invalidateIdleForMaintenanceHold({
            machineId: input.machineId,
            consumerId: input.actor.consumerId,
            requestId: input.requestId,
            conditionKey: `maintenance-hold-release:${input.holdId}`,
            now,
        });
        try
        {
            await this.store.release({
                holdId: input.holdId,
                machineId: input.machineId,
                consumerId: input.actor.consumerId,
                requestId: input.requestId,
                now,
                invalidation,
            });
        }
        catch (error)
        {
            const raced: MaintenanceHoldReceipt | undefined = await this.store.get(input.holdId);
            if (raced && this.isOwned(raced, input) && raced.releasedAtMs !== null)
            {
                return raced;
            }
            throw error;
        }
        return this.readCommitted(input.holdId);
    }

    /**
     * Verifies the requested application scope.
     * @param actor - Authenticated actor.
     * @param scope - Required access scope.
     */
    private requireScope(actor: HoldActor, scope: string): void
    {
        if (!actor.scopes.includes(scope))
        {
            throw new AuthFailure("forbidden");
        }
    }

    /**
     * Checks access to a machine for new holds or list operations.
     * @param actor - Authenticated actor.
     * @param machineId - Requested machine.
     */
    private async requireMachineGrant(actor: HoldActor, machineId: string): Promise<void>
    {
        if (!await this.store.hasMachineGrant(actor.consumerId, machineId))
        {
            throw new ApplicationError("not_found");
        }
    }

    /**
     * Reads a hold for its owner and machine.
     * @param input - Requested actor, hold and machine identities.
     * @returns Receipt for the owned hold.
     */
    private async readOwned(input: HoldActorCommand): Promise<MaintenanceHoldReceipt>
    {
        const row: MaintenanceHoldReceipt | undefined = await this.store.get(input.holdId);
        if (!row || !this.isOwned(row, input))
        {
            throw new ApplicationError("not_found");
        }
        return row;
    }

    /**
     * Reads the receipt after successfully writing a hold change.
     * @param holdId - Original hold identity.
     * @returns Current committed receipt.
     */
    private async readCommitted(holdId: string): Promise<MaintenanceHoldReceipt>
    {
        const row: MaintenanceHoldReceipt | undefined = await this.store.get(holdId);
        if (!row)
        {
            throw new ApplicationError("conflict");
        }
        return row;
    }

    /**
     * Compares an existing active hold with the retried request.
     * @param row - Existing receipt for the hold.
     * @param input - Actor and machine originally chosen.
     * @param reason - Normalized reason for the original hold.
     * @returns Whether the existing active hold satisfies the same request.
     */
    private matchesAcquire(row: MaintenanceHoldReceipt, input: HoldActorCommand, reason: string): boolean
    {
        return this.isOwned(row, input) && row.reason === reason && row.releasedAtMs === null;
    }

    /**
     * Checks ownership without disclosing another consumer's hold.
     * @param row - Current hold receipt.
     * @param input - Requested actor and machine identities.
     * @returns Whether the hold belongs to the same owner and machine.
     */
    private isOwned(row: MaintenanceHoldReceipt, input: HoldActorCommand): boolean
    {
        return row.machineId === input.machineId && row.createdByConsumerId === input.actor.consumerId;
    }
}
