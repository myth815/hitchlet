import { expect, it, vi, type Mock } from "vitest";
import type { DeviceConnectionView } from "@hitchlet/contracts/admin";
import { DeviceConnections, type DeviceDialTarget, type DeviceTargetStore } from "../src/index.js";

/** Two declarations share storage, but each owns only its own dial. */
it("commits concurrent declarations and retargets only the changed device", async () =>
{
    let slots: readonly DeviceDialTarget[] = [];
    const save: Mock<DeviceTargetStore["save"]> = vi.fn(async (next: readonly DeviceDialTarget[]) =>
    {
        slots = next;
    });
    const stopA: Mock<() => void> = vi.fn();
    const stopB: Mock<() => void> = vi.fn();
    const follow: Mock<(target: DeviceDialTarget) => () => void> = vi.fn((target: DeviceDialTarget) => target.identity === "a" ? stopA : stopB);
    const connections: DeviceConnections = new DeviceConnections({ load: async () => slots, save }, follow);
    await connections.start();
    const [a, b]: [DeviceConnectionView, DeviceConnectionView] = await Promise.all([
        connections.apply("a", { direction: "controller", origin: "https://a.test", credential: "first" }),
        connections.apply("b", { direction: "controller", origin: "https://b.test", credential: "second" }),
    ]);
    expect(connections.list()).toEqual([a, b]);
    expect(a).not.toHaveProperty("credential");
    await connections.apply("a", { direction: "controller", origin: "https://a.test/" });
    expect(follow).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(2);
    save.mockRejectedValueOnce(new Error("store unavailable"));
    await expect(connections.apply("a", { direction: "controller", origin: "https://new.test" })).rejects.toThrow();
    expect(connections.list()).toEqual([a, b]);
    expect(stopA).not.toHaveBeenCalled();
    await connections.apply("a", { direction: "controller", origin: "https://new.test" });
    expect(slots[0]).toEqual({ identity: "a", origin: "https://new.test", credential: "first" });
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).not.toHaveBeenCalled();
    expect(connections.allowsFirstEnrollment("a", "other", true)).toBe(false);
    expect(connections.allowsFirstEnrollment("a", "first", false)).toBe(true);
    expect(connections.allowsFirstEnrollment("unknown", "new", false)).toBe(false);
    expect(connections.allowsFirstEnrollment("unknown", "new", true)).toBe(true);
    expect(connections.list()).toHaveLength(2);
    connections.observedInbound("a", vi.fn());
    await vi.waitFor(() => expect(connections.list()).toEqual([b]));
    expect(stopB).not.toHaveBeenCalled();
    await connections.close();
    expect(stopB).toHaveBeenCalledOnce();
});

/** Shutdown does not let a pending file write reopen a transport. */
it("persists an admitted write without reconnecting during shutdown", async () =>
{
    const pending: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const started: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    let writes: number = 0;
    const follow: Mock<(target: DeviceDialTarget) => () => void> = vi.fn(() => vi.fn());
    const connections: DeviceConnections = new DeviceConnections({
        load: async () => [],
        save: async () =>
        {
            writes++;
            started.resolve();
            await pending.promise;
        },
    }, follow);
    await connections.start();
    await expect(connections.apply("a", { direction: "controller", origin: "https://a.test" })).rejects.toThrow("invalid_request");
    const saving: Promise<DeviceConnectionView> = connections.apply("a", { direction: "controller", origin: "https://a.test", credential: "key" });
    await started.promise;
    const closed: Promise<void> = connections.close();
    await expect(connections.apply("b", { direction: "controller", origin: "https://b.test", credential: "late" })).rejects.toThrow("storage_unavailable");
    expect(connections.observedInbound("a", vi.fn())).toBeUndefined();
    pending.resolve();
    await Promise.all([saving, closed]);
    expect(follow).not.toHaveBeenCalled();
    expect(writes).toBe(1);
});

/** An authenticated inbound socket suppresses its old dial even when the store cannot commit. */
it.each([undefined, "https://a.test", "https://moved.test"])("recovers a failed withdrawal or preserves a subsequent declaration %s", async (renewed: string | undefined) =>
{
    const original: DeviceDialTarget = { identity: "a", origin: "https://a.test", credential: "first" };
    const save: Mock<DeviceTargetStore["save"]> = vi.fn<DeviceTargetStore["save"]>();
    save.mockResolvedValue(undefined).mockRejectedValueOnce(new Error("temporarily read-only"));
    const stop: Mock<() => void> = vi.fn();
    const follow: Mock<(target: DeviceDialTarget) => () => void> = vi.fn(() => stop);
    const report: Mock<() => void> = vi.fn();
    const connections: DeviceConnections = new DeviceConnections({ load: async () => [original], save }, follow);
    await connections.start();
    const sync: (() => void) | undefined = connections.observedInbound("a", report);
    expect(stop).toHaveBeenCalledOnce();
    sync?.();
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledOnce();
    expect(connections.list()).toHaveLength(1);
    if (renewed === undefined)
    {
        sync?.();
        await vi.waitFor(() => expect(connections.list()).toEqual([]));
        expect(save).toHaveBeenLastCalledWith([]);
        expect(follow).toHaveBeenCalledOnce();
    }
    else
    {
        await connections.apply("a", { direction: "controller", origin: renewed });
        sync?.();
        expect(follow).toHaveBeenCalledTimes(2);
        expect(connections.list()).toEqual([{ identity: "a", direction: "controller", origin: renewed }]);
    }
    await connections.close();
    const writes: number = save.mock.calls.length;
    sync?.();
    expect(save).toHaveBeenCalledTimes(writes);
});

it("retains the verified certificate, rejects downgrade and retires only the observed target", async () =>
{
    const ssh = { host: "a.test", port: 22, fingerprint: "first" };
    const initial: DeviceDialTarget = { identity: "a", credential: "key", origin: "https://a.test", certificate: "pinned", ssh };
    let targets: readonly DeviceDialTarget[] = [initial];
    const connections = new DeviceConnections({
        load: async () => targets,
        save: async (next) => { targets = next; },
    }, () => () => {});
    await connections.start();
    expect(connections.sshFingerprint("a.test", 22)).toBe("first");
    expect(connections.list()[0]).not.toHaveProperty("ssh");
    await expect(connections.apply("b", {
        direction: "controller", origin: "https://a.test", credential: "other", ssh: { ...ssh, fingerprint: "changed" },
    })).rejects.toThrow();
    expect(targets).toEqual([initial]);
    await expect(connections.apply("a", { direction: "controller", origin: "http://a.test" })).rejects.toThrow("invalid_request");
    await connections.apply("a", { direction: "controller", origin: "https://a.test:9443" });
    await connections.retired(initial);
    expect(targets[0]?.certificate).toEqual("pinned");
    await connections.retired(targets[0]!);
    expect(targets).toEqual([]);
    await connections.close();
});
