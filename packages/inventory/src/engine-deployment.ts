import { createHash } from "node:crypto";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { DockerEngineInstallConflict, EngineDeploymentDeferred, engineDeploymentHostIdentity, UnsupportedEnginePlatform, type EngineDeploymentReceipt, type EngineDeploymentView, type EngineDeploymentTarget, type IDockerEngineDeploymentProvider, type InstalledDockerEngine } from "@hitchlet/contracts/admin";
import type { RegisteredInventoryNode, RegisterInventoryNode } from "./node-registration.js";

/** Matching management connection and any existing Node owner. */
export interface EngineConnectionOwner
{
    /** Current verified management connection. */
    readonly connectionId: string;
    /** How the verified Engine is reached. */
    readonly provider?: EngineDeploymentReceipt["provider"];
    /** Installation ownership for the verified Engine on this enrollment. */
    readonly ownership?: EngineDeploymentReceipt["ownership"];
    /** Node already associated with this Engine, if registered. */
    readonly nodeId: string | null;
    /** The host owning that Node. */
    readonly machineId: string | null;
}

/** Original operation and authorized actor for an interrupted Engine deployment. */
export interface InterruptedEngineDeployment
{
    /** Operation that the Controller must resume. */
    readonly operationId: string;
    /** Original managed operating system. */
    readonly machineId: string;
    /** Administrator who originally accepted the work. */
    readonly operatorId: string;
}

/** Inventory operations that require durable reads or conditional writes. */
export interface EngineDeploymentStore
{
    /**
     * Loads the target's stable Inventory and SSH facts.
     * @param machineId - Selected OS identity.
     * @returns The managed target when a valid enrollment is available.
     */
    target(machineId: string): Promise<EngineDeploymentTarget | undefined>;
    /**
     * Loads the current durable operation on the selected target.
     * @param machineId - Selected OS identity.
     * @returns The saved operation if there has been a submission.
     */
    status(machineId: string): Promise<EngineDeploymentReceipt | null>;
    /**
     * Reads interrupted deployments that can be reclaimed from the existing ledger.
     * @param now - Current Controller time.
     * @returns Original targets and actors for running operations with an expired owner.
     */
    recoverable(now: number): Promise<readonly InterruptedEngineDeployment[]>;
    /**
     * Creates or reclaims the same operation while excluding a running owner.
     * @param target - The enrolled OS that will be changed.
     * @param operationId - New stable identifier used on first submission.
     * @param owner - Claim token for the executing Controller call.
     * @param now - Current Controller time.
     * @param lockedUntil - Recovery time after the bounded provider call.
     * @param operatorId - Actor whose accepted deployment may be recovered.
     * @param expectedOperationId - Resume only this persisted running attempt, when supplied.
     * @returns The claimed receipt, or null when another worker owns it.
     */
    claim(target: EngineDeploymentTarget, operationId: string, owner: string, now: number, lockedUntil: number, operatorId: string, expectedOperationId?: string): Promise<EngineDeploymentReceipt | null>;
    /**
     * Resolves the durable management connection for the authenticated local engine.
     * @param nativeId - Identity proved on the selected host.
     * @returns Its verified connection and Node ownership if known.
     */
    connection(nativeId: string): Promise<EngineConnectionOwner | undefined>;
    /**
     * Commits the outcome only while the operation claim is current.
     * @param receipt - Result or recoverable observed outcome.
     * @param owner - Claim token used during deployment.
     * @param now - Current Controller time.
     */
    finish(receipt: EngineDeploymentReceipt, owner: string, now: number): Promise<void>;
    /**
     * Releases the claim while a native installation remains pending.
     * @param receipt - Unfinished deployment and the current device status.
     * @param owner - Token of the owner releasing the claim.
     * @param now - Time of the device result.
     */
    wait(receipt: EngineDeploymentReceipt, owner: string, now: number): Promise<void>;
}

/** An Engine bound to a verified Inventory node. */
interface RegisteredEngine
{
    /** Completed registration. */
    readonly phase: "registered";
    /** Verified Inventory node. */
    readonly nodeId: string;
    /** Verified management connection used for registration. */
    readonly connectionId: string;
    /** Native provider for the bound Engine. */
    readonly provider: EngineDeploymentReceipt["provider"];
}

/** The Engine still needs a verified management connection. */
interface PendingEngineRegistration
{
    /** The existing deployment can be resumed. */
    readonly phase: "awaiting_connection";
}

/** An Engine could not be registered on the selected target. */
interface FailedEngineRegistration
{
    /** Registration failed. */
    readonly phase: "failed";
    /** Reason recorded against the deployment or reported to the caller. */
    readonly issue: "engine_owned_elsewhere" | "registration_failed";
}

/** Outcome shared by native discovery and installation. */
type EngineRegistration = RegisteredEngine | PendingEngineRegistration | FailedEngineRegistration;

/** Coordinates a managed OS's Docker Engine deployment and Inventory binding. */
export class EngineDeployment
{
    /**
     * Connects the durable Inventory operation to its native implementation.
     * @param store - Domain persistence port.
     * @param provider - Installed native deployment implementation.
     * @param register - Existing verified node registration use case.
     * @param nextId - Stable operation identity generator.
     * @param now - Clock used for the durable owner claim.
     * @param discover - Asks the configured management service to verify a known Engine.
     */
    public constructor(
        private readonly store: EngineDeploymentStore,
        private readonly provider: IDockerEngineDeploymentProvider | undefined,
        private readonly register: (request: RegisterInventoryNode) => Promise<RegisteredInventoryNode>,
        private readonly nextId: () => string,
        private readonly now: () => number,
        private readonly discover?: (nativeId: string, target: EngineDeploymentTarget, managed: boolean) => Promise<void>,
    )
    {}

    /**
     * Reads the deployment option and operation for the selected OS.
     * @param machineId - Selected Inventory identity.
     * @returns Available capability and most recently observed result.
     */
    public async view(machineId: string): Promise<EngineDeploymentView>
    {
        const target: EngineDeploymentTarget | undefined = await this.store.target(machineId);
        return {
            available: Boolean(target && await this.provider?.supports(target)),
            operation: await this.store.status(machineId),
        };
    }

    /**
     * Binds an explicitly selected Engine discovered by the enrolled device.
     * @param machineId - Selected managed operating system.
     * @param nativeId - Native ID selected from device inventory.
     * @param operatorId - Administrator receiving the node registration grant.
     * @returns The verified connection and Inventory node IDs.
     */
    public async attach(machineId: string, nativeId: string, operatorId: string): Promise<Pick<RegisteredEngine, "connectionId" | "nodeId">>
    {
        const target: EngineDeploymentTarget | undefined = await this.store.target(machineId);
        if (!target || !("deviceIdentity" in target))
        {
            throw new ApplicationError("not_found");
        }
        const registered: EngineRegistration = await this.registerEngine(target, nativeId, operatorId, false);
        if (registered.phase !== "registered")
        {
            throw new ApplicationError("conflict");
        }
        return { connectionId: registered.connectionId, nodeId: registered.nodeId };
    }

    /**
     * Records the deployment intent and starts work for the claim owner.
     * @param machineId - Selected Inventory identity.
     * @param operatorId - Authorized administrator starting or resuming work.
     * @param onFailure - Receives unexpected persistence failures from the background run.
     * @returns The durable receipt, including an existing running operation on replay.
     */
    public async start(machineId: string, operatorId: string, onFailure: (failure: unknown) => void): Promise<EngineDeploymentReceipt>
    {
        const target: EngineDeploymentTarget | undefined = await this.store.target(machineId);
        if (!target || !this.provider || !(await this.provider.supports(target)))
        {
            throw new ApplicationError("invalid_request");
        }
        const owner: string = this.nextId();
        const now: number = this.now();
        const receipt: EngineDeploymentReceipt | null = await this.store.claim(target, this.nextId(), owner, now, now + 300_000, operatorId);
        if (!receipt)
        {
            const existing: EngineDeploymentReceipt | null = await this.store.status(machineId);
            if (!existing)
            {
                throw new ApplicationError("conflict");
            }
            return existing;
        }
        void this.run(target, this.provider, receipt, owner, operatorId).catch(onFailure);
        return receipt;
    }

    /**
     * Reclaims and continues persisted deployments after a Controller interruption.
     * @remarks Independent deployments continue even when one cannot resume.
     */
    public async reconcile(): Promise<void>
    {
        const attempts: readonly InterruptedEngineDeployment[] =
            await this.store.recoverable(this.now());
        const failures: unknown[] = [];
        for (const attempt of attempts)
        {
            try
            {
                await this.resume(attempt);
            }
            catch (failure)
            {
                failures.push(failure);
            }
        }
        if (failures.length)
        {
            throw new AggregateError(failures, "Engine deployments could not be resumed");
        }
    }

    /**
     * Revalidates the target and continues under the original operation identity.
     * @param attempt - Interrupted operation's original actor and managed target.
     */
    private async resume(attempt: InterruptedEngineDeployment): Promise<void>
    {
        const target: EngineDeploymentTarget | undefined = await this.store.target(attempt.machineId);
        if (!target || !this.provider)
        {
            return;
        }
        const owner: string = this.nextId();
        const now: number = this.now();
        const receipt: EngineDeploymentReceipt | null = await this.store.claim(
            target, attempt.operationId, owner, now, now + 300_000, attempt.operatorId, attempt.operationId,
        );
        if (receipt)
        {
            await this.run(target, this.provider, receipt, owner, attempt.operatorId);
        }
    }

    /**
     * Observes the actual Engine and associates its existing verified management connection.
     * @param target - The authorized managed operating system.
     * @param provider - The native Engine installer and probe.
     * @param receipt - Persisted operation claim.
     * @param owner - Current ownership token.
     * @param operatorId - Operator to receive the existing node registration grant.
     */
    private async run(
        target: EngineDeploymentTarget,
        provider: IDockerEngineDeploymentProvider,
        receipt: EngineDeploymentReceipt,
        owner: string,
        operatorId: string,
    ): Promise<void>
    {
        let engine: InstalledDockerEngine;
        try
        {
            engine = await provider.ensure(target, receipt.id);
        }
        catch (error)
        {
            if (error instanceof EngineDeploymentDeferred)
            {
                if (error.retry)
                {
                    await this.store.wait({ ...receipt, issue: error.retry.issue ?? null }, owner, this.now());
                }
                return;
            }
            const issue: EngineDeploymentReceipt["issue"] = error instanceof DockerEngineInstallConflict
                ? error.issue
                : error instanceof UnsupportedEnginePlatform ? "unsupported_platform" : "deployment_failed";
            await this.store.finish({ ...receipt, phase: "failed", issue }, owner, this.now());
            return;
        }
        const outcome: EngineDeploymentReceipt = await this.bind(target, receipt, engine, operatorId);
        if (outcome.phase === "awaiting_connection" && engine.managed === true)
        {
            await this.store.wait(outcome, owner, this.now());
            return;
        }
        await this.store.finish(outcome, owner, this.now());
    }

    /**
     * Resolves the verified Engine binding and invokes the established Inventory registration.
     * @param target - Enrolled host whose native identity was measured.
     * @param receipt - Deployment currently owned by the caller.
     * @param engine - Native identity proved on the target.
     * @param operatorId - Registration operator.
     * @returns Safe durable deployment outcome.
     */
    private async bind(target: EngineDeploymentTarget, receipt: EngineDeploymentReceipt, engine: InstalledDockerEngine, operatorId: string): Promise<EngineDeploymentReceipt>
    {
        const observed: EngineDeploymentReceipt = {
            ...receipt,
            engineVersion: engine.version,
            issue: null,
            ...(engine.managed === undefined ? {} : { ownership: engine.managed ? "managed" : "attached" }),
        };
        const outcome: EngineRegistration = await this.registerEngine(target, engine.nativeId, operatorId, engine.managed === true);
        switch (outcome.phase)
        {
            case "registered":
                return { ...observed, phase: outcome.phase, nodeId: outcome.nodeId, provider: outcome.provider };
            case "awaiting_connection":
                return { ...observed, phase: outcome.phase };
            case "failed":
                return { ...observed, phase: outcome.phase, issue: outcome.issue };
        }
    }

    /**
     * Resolves one verified native Engine and registers it on the originally selected host.
     * @param target - Enrolled operating system that owns the Engine.
     * @param nativeId - Native identity to verify.
     * @param operatorId - Administrator receiving the node registration grant.
     * @param managed - The device proved that Hitchlet installed this Engine.
     * @returns The verified binding or the reason it could not be established.
     */
    private async registerEngine(target: EngineDeploymentTarget, nativeId: string, operatorId: string, managed: boolean): Promise<EngineRegistration>
    {
        let connection: EngineConnectionOwner | undefined = await this.store.connection(nativeId);
        if ((!connection || (managed && connection.machineId === target.machineId && connection.ownership === "attached")) && this.discover)
        {
            try
            {
                await this.discover(nativeId, target, managed);
            }
            catch
            {
                return { phase: "awaiting_connection" };
            }
            connection = await this.store.connection(nativeId);
        }
        if (!connection)
        {
            return { phase: "awaiting_connection" };
        }
        if (connection.machineId && connection.machineId !== target.machineId)
        {
            return { phase: "failed", issue: "engine_owned_elsewhere" };
        }
        const connectionId: string = connection.connectionId;
        const provider: EngineDeploymentReceipt["provider"] = connection.provider ?? "docker";
        if (connection.nodeId)
        {
            return { phase: "registered", nodeId: connection.nodeId, connectionId, provider };
        }
        try
        {
            const label: string = nativeId.length <= 100
                ? nativeId
                : nativeId.slice(0, 86) + "…" + createHash("sha256").update(nativeId).digest("hex").slice(0, 12);
            const node: RegisteredInventoryNode = await this.register({
                name: "Docker Engine · " + label,
                machineId: target.machineId,
                connectionId,
                operatorId,
                expectedNativeId: nativeId,
                expectedHostIdentity: engineDeploymentHostIdentity(target),
            });
            return { phase: "registered", nodeId: node.id, connectionId, provider };
        }
        catch
        {
            const current: EngineConnectionOwner | undefined = await this.store.connection(nativeId);
            if (current?.nodeId && current.machineId === target.machineId)
            {
                return { phase: "registered", nodeId: current.nodeId, connectionId: current.connectionId, provider: current.provider ?? provider };
            }
            return { phase: "failed", issue: "registration_failed" };
        }
    }
}
