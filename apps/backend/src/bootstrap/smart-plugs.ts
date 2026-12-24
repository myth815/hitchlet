import { randomBytes, randomUUID } from "node:crypto";
import type {
  PlugBinding,
  PlugDiscovery,
  PlugInput,
  PlugScanSettings,
  WolInterface,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { PlugList, PlugRecord } from "@hitchlet/power-control";
import type { LocalSecretStore } from "./local-secret-store.js";
import {
  normalizeSubnets,
  controllerNics,
  scanScope,
} from "./discovery-subnets.js";
import {
  PlugMismatch,
  samePlug,
  checkPlugIdentity,
  type PlugAdapter,
} from "@hitchlet/inventory";
import { PlugListSchema } from "@hitchlet/contracts/admin";

type Secrets = Pick<LocalSecretStore, "put" | "get" | "remove"> &
  Partial<Pick<LocalSecretStore, "getOrCreate">>;

/** Outlet registration, bindings and pending credential cleanup for this site. */
export interface SmartPlugStore {
  list(machineId?: string): Promise<Omit<PlugList, "providers">>;
  scanSettings(site: string): Promise<PlugScanSettings>;
  saveScanSettings(settings: PlugScanSettings): Promise<void>;
  records(): Promise<PlugRecord[]>;
  get(id: string): Promise<PlugRecord>;
  bind(machineId: string, input: PlugBinding): Promise<void>;
  remove(plug: PlugRecord, expected: string | null): Promise<void>;
  reserveSecret(ref: string): Promise<void>;
  unused(): Promise<{ ref: string }[]>;
  cleaned(ref: string): Promise<void>;
  rename(plug: PlugRecord, name: string): Promise<void>;
  save(
    plug: PlugRecord,
    previous: PlugRecord | undefined,
    now: number,
  ): Promise<void>;
  observe(plug: PlugRecord, now: number): Promise<void>;
  peers(
    site: string,
    exclude: string | null,
  ): Promise<
    {
      id: string;
      name: string;
      seenAtMs: number;
      interfaces: WolInterface[];
    }[]
  >;
}
function conflict(): never {
  throw new ApplicationError("conflict");
}

export class SmartPlugs {
  private readonly preparing = new Set<string>();
  constructor(
    private readonly store: SmartPlugStore,
    private readonly adapters: readonly PlugAdapter[],
    private readonly secrets: Secrets | undefined,
    private readonly now: () => number,
  ) {
    if (new Set(adapters.map((a) => a.provider.id)).size !== adapters.length)
      throw new Error("Duplicate plug provider");
  }
  private adapter(provider?: string) {
    const match =
      provider === undefined && this.adapters.length === 1
        ? this.adapters[0]
        : this.adapters.find((a) => a.provider.id === provider);
    if (!match) throw new ApplicationError("invalid_request");
    return match;
  }
  async list(machineId?: string) {
    return PlugListSchema.parse({
      ...(await this.store.list(machineId)),
      providers: this.adapters.map((a) => a.provider),
    });
  }
  async scanSettings(site: string) {
    const [settings, relays] = await Promise.all([
      this.store.scanSettings(site),
      Promise.allSettled(
        this.adapters.map(async (a) => a.relaySubnets?.(site)),
      ),
    ]);
    return scanScope(
      settings,
      site === "local" ? controllerNics().map((n) => n.cidr) : [],
      relays.flatMap((r) => (r.status === "fulfilled" ? (r.value ?? []) : [])),
    );
  }
  async configureScan(settings: PlugScanSettings) {
    await this.store.saveScanSettings({
      ...settings,
      subnets: settings.subnets ? normalizeSubnets(settings.subnets) : null,
    });
    return this.scanSettings(settings.siteId);
  }
  async discover(site: string, address?: string) {
    const settings = await this.scanSettings(site);
    const scans = await Promise.allSettled(
      this.adapters.map(async (a) => {
        const found = await a.scan?.(settings, address);
        if (!found) return;
        return {
          paths: found.paths,
          candidates: found.candidates.map((c) => ({
            ...c,
            provider: a.provider.id,
          })),
        };
      }),
    );
    const results: PlugDiscovery = { paths: 0, candidates: [] };
    for (const scan of scans) {
      if (scan.status !== "fulfilled" || !scan.value) continue;
      results.paths += scan.value.paths;
      results.candidates.push(...scan.value.candidates);
    }
    const rows = await this.store.records();
    await Promise.allSettled(
      results.candidates.map(async (candidate) => {
        const p = rows.find(
          (item) => samePlug(item, candidate) && item.siteId === site,
        );
        if (p) await this.read(p, false, candidate.address);
      }),
    );
    return results;
  }
  async bind(machineId: string, input: PlugBinding) {
    await this.store.bind(machineId, input);
    return this.list(machineId);
  }
  async remove(id: string, expected: string | null) {
    await this.store.remove(await this.store.get(id), expected);
    await this.cleanup();
    return this.list();
  }
  async cleanup() {
    if (!this.secrets) return;
    for (const { ref } of await this.store.unused()) {
      if (this.preparing.has(ref)) continue;
      await this.secrets.remove(ref);
      await this.store.cleaned(ref);
    }
  }
  async register(input: PlugInput) {
    const adapter = this.adapter(input.provider);
    adapter.validate(input.deviceId, input.token);
    const provider = adapter.provider.id;
    const previous = (await this.store.records()).find((p) =>
      samePlug(p, { provider, deviceId: input.deviceId }),
    );
    const siteId = input.siteId ?? "local";
    if (previous && previous.siteId !== siteId) conflict();
    const p: PlugRecord = previous ?? {
      peripheralId: randomUUID(),
      siteId,
      deviceId: input.deviceId,
      provider,
      model: null,
      metered: null,
      name:
        input.name ??
        adapter.provider.name + "插座 " + input.deviceId.slice(-4),
      address: input.address ?? null,
      fingerprint: null,
      secretRef: null,
      revision: 0,
      watts: null,
      on: null,
      status: "pending",
      lastSeen: null,
      machineId: null,
      machineName: null,
      bindingId: null,
      pendingOperationId: null,
    };
    if (!previous || input.address || input.token)
      await this.persist({ ...p }, previous, input);
    return this.list();
  }
  async edit(id: string, input: Partial<PlugInput>) {
    const previous = await this.store.get(id);
    this.adapter(previous.provider).validate(previous.deviceId, input.token);
    if (!input.token && !input.address) {
      if (input.name) await this.store.rename(previous, input.name);
      return this.list();
    }
    await this.persist(
      { ...previous, name: input.name ?? previous.name },
      previous,
      input,
    );
    return this.list();
  }
  async refresh(id: string) {
    await this.read(await this.store.get(id), false);
    return this.list();
  }
  private async persist(
    p: PlugRecord,
    previous: PlugRecord | undefined,
    input: Partial<PlugInput>,
  ) {
    const now = this.now();
    const token = input.token;
    if (token && !this.secrets)
      throw new ApplicationError("execution_mode_unsupported");
    if (!previous || input.address || token) {
      if (p.lastSeen === null && input.address) p.address = input.address;
      const result = await this.probe(p, false, input.address, token);
      // A replacement token must prove the same device before displacing a working one.
      if (
        !result &&
        previous &&
        previous.lastSeen !== null &&
        (token || input.address)
      )
        conflict();
    }
    let staged: string | undefined;
    try {
      if (token && this.secrets) {
        if (this.secrets.getOrCreate) {
          staged = "secret:" + randomBytes(16).toString("hex");
          this.preparing.add(staged);
          await this.store.reserveSecret(staged);
          await this.secrets.getOrCreate(staged, () => token);
        } else staged = await this.secrets.put(token);
        p.secretRef = staged;
      }
      await this.store.save(p, previous, now);
    } finally {
      if (staged) this.preparing.delete(staged);
      await this.cleanup();
    }
  }
  // Reads may use the supplied host. A write must use a separately verified route.
  private async probe(
    p: PlugRecord,
    independent: boolean,
    hint?: string,
    provided?: string,
  ) {
    const token =
      provided ??
      (p.secretRef
        ? await this.secrets?.get(p.secretRef).catch(() => undefined)
        : undefined);
    p.watts = null;
    p.on = null;
    const adapter = this.adapter(p.provider);
    if (!token && adapter.provider.credential !== null) {
      p.status = "pending";
      return;
    }
    p.status = "offline";
    const attempt = async (address: string, exclude: string | null) => {
      const clients = await adapter.clients({
        siteId: p.siteId,
        deviceId: p.deviceId,
        address,
        token,
        exclude,
      });
      for (const client of clients) {
        try {
          const identity = await client.identify();
          checkPlugIdentity(p, identity);
          const on = await client.state();
          p.on = on;
          p.model = identity.model;
          p.fingerprint = identity.fingerprint;
          p.metered = !!client.watts;
          p.address = address;
          p.lastSeen = this.now();
          p.status =
            exclude === null && !!p.machineId ? "relayOnly" : "verified";
          if (!independent && client.watts)
            p.watts = await client.watts().catch(() => null);
          return { client, on };
        } catch (error) {
          if (error instanceof PlugMismatch) p.status = "mismatch";
        }
      }
    };
    const addresses = new Set(
      [hint, p.address].filter((a): a is string => !!a),
    );
    for (const address of addresses) {
      const result = await attempt(address, p.machineId);
      if (result) return result;
    }
    if (adapter.scan) {
      const updated = (
        await adapter.scan(await this.scanSettings(p.siteId), undefined, true)
      ).candidates.find((c) => c.deviceId === p.deviceId);
      if (updated && !addresses.has(updated.address)) {
        addresses.add(updated.address);
        const result = await attempt(updated.address, p.machineId);
        if (result) return result;
      }
    }
    if (!independent && p.machineId && adapter.relaySubnets)
      for (const address of addresses) {
        const result = await attempt(address, null);
        if (result) return result;
      }
  }
  async read(original: PlugRecord, independent: boolean, hint?: string) {
    const p = { ...original },
      now = this.now();
    const result = await this.probe(p, independent, hint);
    if (independent && result) p.watts = original.watts;
    await this.store.observe(p, now);
    return result ? { ...result, metered: p.metered, watts: p.watts } : null;
  }
}
