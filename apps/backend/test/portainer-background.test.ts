import { afterEach, describe, expect, it, vi } from "vitest";
import { ControllerBackgroundLoops } from "../src/entrypoints/background/controller-lanes.js";
import { refreshProviderObservations } from "../src/workflows/provision-environment/scheduling.js";
import { backgroundFailureLogFields } from "../src/bootstrap/logging/background-failures.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe("Portainer background loops", () => {
  it.each(["wakeReconcile", "wakeLease"] as const)(
    "coalesces committed work signaled by %s before the periodic scan",
    async (wake) => {
      vi.useFakeTimers();
      const active = deferred();
      const pass = vi.fn().mockResolvedValue(undefined);
      pass.mockImplementationOnce(() => active.promise);
      const loops = new ControllerBackgroundLoops({
        refreshObservations: async () => undefined,
        reconcile: wake === "wakeReconcile" ? pass : async () => undefined,
        reconcileLeaseIntents:
          wake === "wakeLease" ? pass : async () => undefined,
        onReconcileSuccess: () => undefined,
        onLeaseSuccess: () => undefined,
        onFailure: () => undefined,
      });
      try {
        loops[wake]();
        await vi.advanceTimersByTimeAsync(0);
        loops[wake]();
        loops[wake]();
        await vi.advanceTimersByTimeAsync(0);
        expect(pass).toHaveBeenCalledTimes(1);
        active.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(pass).toHaveBeenCalledTimes(2);
      } finally {
        active.resolve();
        await loops.close();
      }
    },
  );

  it("shows a new durable provision to the worker while earlier native work is still running", async () => {
    vi.useFakeTimers();
    const active = deferred();
    const provision = vi.fn().mockResolvedValue(undefined);
    provision.mockImplementationOnce(() => active.promise);
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => undefined,
      reconcileProvision: provision,
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: () => undefined,
    });
    try {
      loops.wakeProvision();
      await vi.advanceTimersByTimeAsync(0);
      loops.wakeProvision();
      await vi.advanceTimersByTimeAsync(0);
      expect(provision).toHaveBeenCalledTimes(2);
    } finally {
      active.resolve();
      await loops.close();
    }
  });

  it("finishes other providers and disk observations before reporting the original Tart failure", async () => {
    const calls: string[] = [];
    const result = { checked: 0, refreshed: 0, unhealthy: 0, expired: 0 };
    const tartFailure = new Error("synthetic Tart write failure");
    const admin = {
      async refreshDockerObservations() {
        calls.push("docker");
        return result;
      },
      async refreshTartObservations() {
        calls.push("tart");
        throw tartFailure;
      },
      async refreshHyperVObservations() {
        calls.push("hyperv");
        return result;
      },
    };
    const failed = deferred();
    const onFailure = vi.fn(() => failed.resolve());
    const loops = new ControllerBackgroundLoops({
      refreshObservations: () =>
        refreshProviderObservations(
          admin,
          async () => {
            calls.push("disks");
          },
          true,
        ),
      reconcile: async () => undefined,
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure,
    });

    loops.start();
    try {
      await failed.promise;
      expect(calls).toEqual(["docker", "tart", "hyperv", "disks"]);
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(
        "observation",
        tartFailure,
      );
    } finally {
      await loops.close();
    }
  });

  it("keeps native passes disabled in Portainer mode and preserves multiple errors", async () => {
    const providerError = new RangeError("synthetic provider failure");
    const diskError = new TypeError("synthetic disk failure");
    const admin = {
      refreshDockerObservations: vi.fn().mockRejectedValue(providerError),
      refreshTartObservations: vi.fn(),
      refreshHyperVObservations: vi.fn(),
    };
    const observeDisks = vi.fn().mockRejectedValue(diskError);
    const outcome = refreshProviderObservations(admin, observeDisks, false);

    await expect(outcome).rejects.toMatchObject({
      errors: [providerError, diskError],
    });
    expect(admin.refreshTartObservations).not.toHaveBeenCalled();
    expect(admin.refreshHyperVObservations).not.toHaveBeenCalled();
    expect(observeDisks).toHaveBeenCalledOnce();
    const fields = await outcome.catch((error: unknown) =>
      backgroundFailureLogFields("observation", error),
    );
    expect(fields).toEqual({
      kind: "observation",
      errorName: "AggregateError",
      errorNames: ["RangeError", "TypeError"],
    });
  });

  it("keeps refreshing observations while startup reconciliation is slow", async () => {
    vi.useFakeTimers();
    const reconcileGate = deferred();
    const reconcileStarted = deferred();
    let reconcileCalls = 0;
    let refreshCalls = 0;
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => {
        refreshCalls++;
      },
      reconcile: async () => {
        reconcileCalls++;
        reconcileStarted.resolve();
        await reconcileGate.promise;
      },
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: () => undefined,
      observationIntervalMs: 10,
      reconcileIntervalMs: 2,
    });

    loops.start();
    await reconcileStarted.promise;
    await vi.advanceTimersByTimeAsync(50);

    expect(refreshCalls).toBeGreaterThanOrEqual(3);
    expect(reconcileCalls).toBe(1);

    const closing = loops.close();
    reconcileGate.resolve();
    await closing;
  });

  it("retries network settlement independently while local cleanup retains its own failure state", async () => {
    vi.useFakeTimers();
    const remote = deferred();
    const localError = new Error("ledger unavailable");
    const gatewayError = new Error("gateway unavailable");
    const cleanup = vi.fn(async () => 0).mockRejectedValueOnce(localError);
    const networks = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(gatewayError)
      .mockImplementationOnce(async () => {
        await remote.promise;
      });
    const healthy = vi.fn();
    const failure = vi.fn();
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => undefined,
      reconcileProvision: async () => undefined,
      reconcileCleanup: cleanup,
      reconcileNetworks: networks,
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onCleanupSuccess: healthy,
      onFailure: failure,
    });
    try {
      loops.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(failure).toHaveBeenCalledWith("network", gatewayError);
      expect(failure).toHaveBeenCalledWith("cleanup", localError);
      expect(healthy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(networks).toHaveBeenCalledTimes(2);
      expect(healthy).toHaveBeenCalledTimes(4);
      remote.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(networks).toHaveBeenCalledTimes(3);
      expect(failure).toHaveBeenCalledTimes(2);
    } finally {
      remote.resolve();
      await loops.close();
    }
    await vi.advanceTimersByTimeAsync(4_000);
    expect(networks).toHaveBeenCalledTimes(3);
  });

  it("attributes cache-lane failures without blocking main reconciliation", async () => {
    vi.useFakeTimers();
    const cacheError = new Error("controlled provider failure");
    const failure = deferred();
    let mainCalls = 0;
    let failureKind = "";
    let reportedError: unknown;
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => {
        mainCalls++;
      },
      reconcileLeaseIntents: async () => undefined,
      reconcileCache: async () => {
        throw cacheError;
      },
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: (kind, error) => {
        failureKind = kind;
        reportedError = error;
        failure.resolve();
      },
    });

    loops.start();
    await failure.promise;
    await vi.advanceTimersByTimeAsync(0);

    expect(failureKind).toBe("cache");
    expect(reportedError).toBe(cacheError);
    expect(mainCalls).toBe(1);
    await loops.close();
  });

  it("keeps recovery unavailable after a lease-lane failure until that lane succeeds", async () => {
    vi.useFakeTimers();
    let mainHealthy = false;
    let leaseHealthy = false;
    let recovery = "recovering";
    let leaseAttempts = 0;
    const updateRecovery = () => {
      recovery = mainHealthy && leaseHealthy ? "ready" : "unavailable";
    };
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => undefined,
      reconcileLeaseIntents: async () => {
        leaseAttempts++;
        if (leaseAttempts === 1) throw new Error("SQLite busy");
      },
      onReconcileSuccess: () => {
        mainHealthy = true;
        updateRecovery();
      },
      onLeaseSuccess: () => {
        leaseHealthy = true;
        updateRecovery();
      },
      onFailure: (kind) => {
        if (kind === "reconcile") mainHealthy = false;
        if (kind === "lease") leaseHealthy = false;
        updateRecovery();
      },
      leaseIntervalMs: 1_000,
    });

    loops.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(recovery).toBe("ready");
    expect(leaseAttempts).toBe(2);

    await loops.close();
  });

  it("waits for an in-flight lease decision and starts no lease writes after close", async () => {
    vi.useFakeTimers();
    const leaseGate = deferred();
    const leaseStarted = deferred();
    let leaseWrites = 0;
    let storageClosed = false;
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => undefined,
      reconcileLeaseIntents: async () => {
        leaseStarted.resolve();
        await leaseGate.promise;
        if (storageClosed) throw new Error("lease write after storage close");
        leaseWrites++;
      },
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: () => undefined,
      leaseIntervalMs: 10,
    });

    loops.start();
    await leaseStarted.promise;
    const closing = loops.close();
    let closeFinished = false;
    void closing.then(() => (closeFinished = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(closeFinished).toBe(false);

    leaseGate.resolve();
    await closing;
    storageClosed = true;
    await vi.advanceTimersByTimeAsync(100);

    expect(leaseWrites).toBe(1);
    expect(closeFinished).toBe(true);
  });

  it("waits for an in-flight observation before storage shutdown and starts no later writes", async () => {
    vi.useFakeTimers();
    const observationGate = deferred();
    const observationStarted = deferred();
    let writes = 0;
    let storageClosed = false;
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => {
        observationStarted.resolve();
        await observationGate.promise;
        if (storageClosed) throw new Error("write after storage close");
        writes++;
      },
      reconcile: async () => undefined,
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: () => undefined,
      observationIntervalMs: 10,
      reconcileIntervalMs: 2,
    });

    loops.start();
    await observationStarted.promise;
    const closing = loops.close();
    let closeFinished = false;
    void closing.then(() => (closeFinished = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(closeFinished).toBe(false);

    observationGate.resolve();
    await closing;
    storageClosed = true;
    await vi.advanceTimersByTimeAsync(100);

    expect(writes).toBe(1);
    expect(closeFinished).toBe(true);
  });
});
