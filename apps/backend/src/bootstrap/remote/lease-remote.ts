import { randomBytes } from "node:crypto";
import ssh2 from "ssh2";
import { z } from "zod";
import {
  effectiveLeaseAccessExpiry,
  isLeaseAccessible,
  isLeaseAccessAuthorized,
} from "@hitchlet/access";
import { LeaseTiming } from "@hitchlet/leases";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import {
  LeaseRemoteStatusSchema,
  type DesktopPack,
  leaseRemotePorts,
  type LeaseDesktopProtocol,
} from "@hitchlet/contracts";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { SecretStore } from "@hitchlet/identity/secrets";
import type {
  SQLiteAllocationPower,
  SQLiteLeaseRemoteStore,
  LeaseRemoteRow,
} from "@hitchlet/sqlite/execution";
import { DockerAllocationRuntime } from "@hitchlet/provider-docker";
import type { DockerSshConnections } from "../providers/runtime/docker-connections.js";
import type { DockerVncTools } from "../providers/runtime/runtime-tool-packs.js";
import { DockerDesktop } from "./docker-desktop.js";
import { dialConsumerTunnel } from "./consumer-tunnel.js";
import { readBytes } from "./network.js";

const timing = new LeaseTiming();
const protocols = ["ssh", "vnc"] as const;
const credentialSchema = z.discriminatedUnion("protocol", [
  z.object({
    protocol: z.literal("ssh"),
    publicKey: z.string(),
    privateKey: z.string(),
  }),
  z.object({ protocol: z.literal("vnc"), password: z.string() }),
]);

interface ActiveLease {
  id: string;
  generation: number;
  allocation: string;
  expiresAt: number;
}

export class LeaseRemoteServices {
  private readonly operations = new Map<string, Promise<unknown>>();
  private cleanupScan: { after: bigint; through: bigint } | undefined;

  constructor(
    private readonly store: Pick<
      SQLiteLeaseRemoteStore,
      "allocation" | "list" | "add" | "update" | "remove" | "released"
    >,
    private readonly access: LeaseAccessReadPort,
    private readonly allocations: Pick<SQLiteAllocationPower, "target">,
    private readonly docker: Pick<DockerSshConnections, "forDeviceRevision">,
    private readonly secrets: Pick<SecretStore, "put" | "get" | "remove">,
    private readonly tools: Pick<
      DockerVncTools,
      "available" | "attach" | "detach"
    >,
  ) {}

  private async lease(
    owner: string,
    ticket: string,
    allowStopped = false,
  ): Promise<ActiveLease | undefined> {
    const lease = await this.access.readLeaseAccessContext(ticket, owner);
    const generation = lease?.facts.generation;
    const authorized =
      allowStopped && lease?.facts.observedState === "stopped"
        ? isLeaseAccessAuthorized
        : isLeaseAccessible;
    if (
      !lease ||
      generation == null ||
      lease.executionMode !== "docker" ||
      !authorized(lease.facts, generation, Date.now(), timing)
    )
      return;
    const allocation = await this.store.allocation(lease.leaseId, generation);
    if (!allocation) return;
    return {
      id: lease.leaseId,
      generation,
      allocation,
      expiresAt: effectiveLeaseAccessExpiry(lease.facts),
    };
  }

  async status(owner: string, ticket: string) {
    const lease = await this.lease(owner, ticket, true);
    if (!lease) throw notFound();
    const rows = await this.store.list(lease.id, lease.generation);
    const desktops = await this.desktopOptions(
      lease.allocation,
      lease.generation,
    );
    return LeaseRemoteStatusSchema.parse(
      protocols.map((protocol) => {
        const row = rows.find((item) => item.protocol === protocol);
        return {
          protocol,
          state: row?.state ?? "closed",
          issue: row?.issue ?? null,
          ...(protocol === "vnc"
            ? { desktops, ...(row?.desktop ? { desktop: row.desktop } : {}) }
            : {}),
        };
      }),
    );
  }

  private async desktopOptions(allocationId: string, generation: number) {
    try {
      const { toolTarget } = await this.target(allocationId, generation);
      return await this.tools.available(toolTarget);
    } catch {
      return [];
    }
  }

  async available(owner: string, ticket: string) {
    const lease = await this.lease(owner, ticket);
    if (!lease) return [];
    return (await this.store.list(lease.id, lease.generation))
      .filter((row) => row.state === "ready")
      .map((row) => row.protocol);
  }

  async change(
    owner: string,
    ticket: string,
    protocol: LeaseDesktopProtocol,
    enabled: boolean,
    desktop?: DesktopPack,
    expectedBinding?: string,
  ) {
    return this.withLease(
      owner,
      ticket,
      async (lease) => {
        const row = (await this.store.list(lease.id, lease.generation)).find(
          (item) => item.protocol === protocol,
        );
        if (expectedBinding && row?.secret_ref !== expectedBinding)
          throw notFound();
        if (enabled) {
          await this.enableService(
            owner,
            ticket,
            lease,
            protocol,
            row,
            desktop,
          );
        } else if (row && (!desktop || row.desktop === desktop)) {
          await this.store.update(row, "closing", null);
          await this.finishClose(row).catch(() => undefined);
        }
        return this.status(owner, ticket);
      },
      !enabled,
    );
  }

  async openManaged(
    owner: string,
    ticket: string,
    protocol: LeaseDesktopProtocol,
    desktop?: DesktopPack,
  ) {
    return this.withLease(owner, ticket, async (lease) => {
      const row = (await this.store.list(lease.id, lease.generation)).find(
        (item) => item.protocol === protocol,
      );
      if (
        row?.state !== "ready" ||
        (desktop && row.desktop !== desktop) ||
        (protocol === "ssh" && !(await this.listenerAvailable(row, lease)))
      )
        await this.enableService(owner, ticket, lease, protocol, row, desktop);
      const endpoint = await this.endpoint(owner, ticket, protocol, desktop);
      if (!endpoint) throw conflict("access_material_unavailable");
      return endpoint;
    });
  }

  private async listenerAvailable(row: LeaseRemoteRow, lease: ActiveLease) {
    try {
      const socket = await this.dial(
        row,
        lease.expiresAt,
        AbortSignal.timeout(5000),
      );
      socket.destroy();
      return true;
    } catch {
      return false;
    }
  }

  private async withLease<T>(
    owner: string,
    ticket: string,
    action: (lease: ActiveLease) => Promise<T>,
    allowStopped = false,
  ) {
    const lease = await this.lease(owner, ticket, allowStopped);
    if (!lease) throw notFound();
    return this.serialize(lease.allocation, async () =>
      action(await this.requireLease(owner, ticket, lease, allowStopped)),
    );
  }

  private async requireLease(
    owner: string,
    ticket: string,
    expected: ActiveLease,
    allowStopped = false,
  ) {
    const current = await this.lease(owner, ticket, allowStopped);
    if (
      current?.id !== expected.id ||
      current.generation !== expected.generation ||
      current.allocation !== expected.allocation
    )
      throw notFound();
    return current;
  }

  private async enableService(
    owner: string,
    ticket: string,
    lease: ActiveLease,
    protocol: LeaseDesktopProtocol,
    row: LeaseRemoteRow | undefined,
    desktop?: DesktopPack,
  ) {
    if (row?.state === "closing") throw conflict("lease_not_accessible");
    const selected =
      protocol === "vnc" ? (desktop ?? row?.desktop ?? "basic") : null;
    if (!selected || selected === row?.desktop)
      return this.start(owner, ticket, lease, protocol, selected, row);
    if (
      (row || desktop) &&
      !(await this.desktopOptions(lease.allocation, lease.generation)).includes(
        selected,
      )
    )
      throw conflict("tool_pack_unsupported");
    if (!row) return this.start(owner, ticket, lease, protocol, selected);

    await this.store.update(row, "closing", null);
    await this.finishClose(row);
    let started = false;
    try {
      started = await this.start(owner, ticket, lease, protocol, selected);
      return started;
    } finally {
      if (!started && row.state === "ready" && row.desktop)
        await this.restoreDesktop(owner, ticket, lease, row.desktop).catch(
          () => undefined,
        );
    }
  }

  private async restoreDesktop(
    owner: string,
    ticket: string,
    lease: ActiveLease,
    desktop: DesktopPack,
  ) {
    await this.requireLease(owner, ticket, lease);
    const failed = (await this.store.list(lease.id, lease.generation)).find(
      (row) => row.protocol === "vnc",
    );
    // Only replace a failed attempt once its mount and service have been cleaned up.
    if (failed && failed.state !== "unavailable") return;
    if (failed) await this.forget(failed);
    await this.start(owner, ticket, lease, "vnc", desktop);
  }

  private async start(
    owner: string,
    ticket: string,
    lease: ActiveLease,
    protocol: LeaseDesktopProtocol,
    selected: DesktopPack | null,
    row?: LeaseRemoteRow,
  ): Promise<boolean> {
    if (!row) {
      const keys =
        protocol === "ssh"
          ? ssh2.utils.generateKeyPairSync("ed25519")
          : undefined;
      const credentials = keys
        ? {
            protocol: "ssh",
            publicKey: keys.public,
            privateKey: keys.private,
          }
        : { protocol: "vnc", password: randomBytes(6).toString("base64url") };
      const secret = await this.secrets.put(JSON.stringify(credentials));
      try {
        if (
          !(await this.store.add(
            lease.id,
            lease.generation,
            protocol,
            lease.allocation,
            secret,
            selected,
          ))
        )
          throw conflict("lease_not_accessible");
      } catch (error) {
        await this.secrets.remove(secret);
        throw error;
      }
      row = (await this.store.list(lease.id, lease.generation)).find(
        (item) => item.protocol === protocol,
      );
    }
    if (!row) throw notFound();
    await this.store.update(row, "opening", null);
    let issue = "device_unavailable";
    let cleanup: (() => Promise<void>) | undefined;
    try {
      const target = await this.target(
        row.allocation_id,
        Number(row.generation),
      );
      const credentials = credentialSchema.parse(
        JSON.parse(await this.secrets.get(row.secret_ref)),
      );
      if (credentials.protocol !== protocol)
        throw new Error("Remote credential protocol changed");
      let pack: string | undefined;
      if (protocol === "vnc") {
        issue = "desktop_tool_unavailable";
        cleanup = () => this.stop(target, protocol);
        pack = await this.tools.attach(
          target.toolTarget,
          row.desktop ?? "basic",
          async () => {
            await this.requireLease(owner, ticket, lease);
          },
        );
        if (!pack) {
          await this.store.update(row, "unavailable", issue);
          return false;
        }
      }
      issue = "service_unavailable";
      cleanup ??= () => this.stop(target, protocol);
      const result = await target.desktop.open(
        protocol,
        credentials.protocol === "ssh"
          ? credentials.publicKey
          : credentials.password,
        pack,
      );
      if (!result) {
        await cleanup?.();
        cleanup = undefined;
        await this.store.update(row, "unavailable", "unsupported_image");
        return false;
      }
      const current = await this.requireLease(owner, ticket, lease);
      issue = "consumer_path_unavailable";
      const signal = AbortSignal.timeout(10_000);
      const socket = await this.dial(row, current.expiresAt, signal);
      try {
        const prefix = protocol === "ssh" ? "SSH-" : "RFB ";
        const banner = await readBytes(socket, prefix.length, signal);
        if (banner.toString("ascii") !== prefix)
          throw new Error("Protocol did not respond");
      } finally {
        socket.destroy();
      }
      await this.requireLease(owner, ticket, lease);
      await this.store.update(
        row,
        "ready",
        null,
        result.username,
        result.fingerprint,
      );
      return true;
    } catch {
      if (cleanup) {
        try {
          await cleanup();
        } catch {
          await this.store.update(row, "closing", issue);
          return false;
        }
      }
      await this.store.update(row, "unavailable", issue);
    }
    return false;
  }

  async endpoint(
    owner: string,
    ticket: string,
    protocol: LeaseDesktopProtocol,
    desktop?: DesktopPack,
  ) {
    const lease = await this.lease(owner, ticket);
    if (!lease) return;
    const row = (await this.store.list(lease.id, lease.generation)).find(
      (item) => item.protocol === protocol,
    );
    if (
      !row ||
      row.state !== "ready" ||
      !row.username ||
      (desktop && row.desktop !== desktop)
    )
      return;
    return {
      host: "localhost",
      port: leaseRemotePorts[protocol],
      binding: row.secret_ref,
      generation: lease.generation,
      username: row.username,
      ...(row.fingerprint ? { hostKeyFingerprint: row.fingerprint } : {}),
      dial: async (signal: AbortSignal) => {
        const current = await this.lease(owner, ticket);
        const active =
          current &&
          (await this.store.list(current.id, current.generation)).find(
            (item) => item.protocol === protocol,
          );
        if (
          !current ||
          active?.state !== "ready" ||
          active.secret_ref !== row.secret_ref
        )
          throw notFound();
        try {
          return await this.dial(row, current.expiresAt, signal);
        } catch (failure) {
          signal.throwIfAborted();
          await this.change(
            owner,
            ticket,
            protocol,
            true,
            undefined,
            row.secret_ref,
          );
          const lease = await this.lease(owner, ticket);
          const recovered =
            lease &&
            (await this.store.list(lease.id, lease.generation)).find(
              (item) => item.protocol === protocol,
            );
          if (
            !lease ||
            recovered?.state !== "ready" ||
            recovered.secret_ref !== row.secret_ref ||
            recovered.fingerprint !== row.fingerprint
          )
            throw failure;
          return this.dial(recovered, lease.expiresAt, signal);
        }
      },
      credentials: async () => {
        const credentials = credentialSchema.parse(
          JSON.parse(await this.secrets.get(row.secret_ref)),
        );
        if (credentials.protocol !== protocol) throw notFound();
        return credentials;
      },
    };
  }

  async reconcile() {
    const scan = this.cleanupScan;
    const rows = await this.store.released(
      scan?.after ?? 0n,
      scan?.through ?? null,
    );
    const last = rows.at(-1);
    this.cleanupScan =
      last && last.cleanup_cursor < last.cleanup_end
        ? { after: last.cleanup_cursor, through: last.cleanup_end }
        : undefined;
    const busy = new Set(this.operations.keys());
    await Promise.all(
      rows.map(async (row) => {
        if (busy.has(row.allocation_id)) return;
        await this.serialize(row.allocation_id, async () => {
          const current = (
            await this.store.list(row.lease_id, Number(row.generation))
          ).find((entry) => entry.protocol === row.protocol);
          if (
            current?.secret_ref !== row.secret_ref ||
            current.state !== row.state
          )
            return;
          if (row.cleanup_status !== "complete")
            await this.finishClose(current);
          else await this.forget(current);
        }).catch(() => undefined);
      }),
    );
  }

  private async serialize<T>(allocation: string, action: () => Promise<T>) {
    const earlier = this.operations.get(allocation);
    const result = (earlier?.catch(() => undefined) ?? Promise.resolve()).then(
      action,
    );
    this.operations.set(allocation, result);
    try {
      return await result;
    } finally {
      if (this.operations.get(allocation) === result)
        this.operations.delete(allocation);
    }
  }

  private async finishClose(row: LeaseRemoteRow) {
    await this.stop(
      await this.target(row.allocation_id, Number(row.generation), true),
      row.protocol,
    );
    await this.forget(row);
  }

  private async stop(
    target: Awaited<ReturnType<LeaseRemoteServices["target"]>>,
    protocol: LeaseDesktopProtocol,
  ) {
    await target.desktop.close(protocol);
    if (protocol === "vnc") await this.tools.detach(target.toolTarget);
  }

  private async forget(row: LeaseRemoteRow) {
    await this.secrets.remove(row.secret_ref);
    await this.store.remove(row);
  }

  private async target(
    allocationId: string,
    generation: number,
    cleanup = false,
  ) {
    const target = await this.allocations.target(allocationId);
    if (
      target.provider !== "docker" ||
      target.identity.purpose !== "tenant" ||
      target.identity.generation !== generation
    )
      throw notFound();
    const config = z
      .object({ runtimeProfile: NodeRuntimeConfigSchema })
      .parse(JSON.parse(target.config));
    const channel = await this.docker.forDeviceRevision(
      target.revisionId,
      cleanup,
    );
    if (!channel) throw notFound();
    const runtime = new DockerAllocationRuntime(channel, target);
    const containerId = await runtime.workload();
    return {
      target,
      containerId,
      profile: config.runtimeProfile,
      desktop: new DockerDesktop(runtime, containerId),
      toolTarget: {
        allocationId: target.identity.allocationId,
        generation: target.identity.generation,
        containerId,
        connectionRevisionId: target.identity.connectionRevisionId,
        runtimeIdentityId: target.identity.runtimeIdentityId,
        nodeId: target.nodeId,
      },
    };
  }

  private async dial(
    row: LeaseRemoteRow,
    expiresAtMs: number,
    signal: AbortSignal,
  ) {
    const { target, containerId, profile } = await this.target(
      row.allocation_id,
      Number(row.generation),
    );
    const {
      installationId,
      runtimeIdentityId,
      allocationId,
      operationId,
      generation,
    } = target.identity;
    return dialConsumerTunnel(
      profile,
      this.secrets,
      {
        installationId,
        runtimeIdentityId,
        allocationId,
        operationId,
        generation,
        engineId: target.engineId,
        containerId,
        contractHash: target.contractHash,
        protocol: row.protocol,
        expiresAtMs,
      },
      signal,
    );
  }
}
