import { describe, expect, it } from "vitest";
import {
  hostSnapshotSchema,
  type HostSnapshot,
} from "@hitchlet/contracts/internal";
import {
  classifyFreshHumanPresence,
  classifyHumanPresence,
} from "../src/host-presence.js";

const observedAt: string = "2026-10-20T00:00:00.000Z";
const base: HostSnapshot = hostSnapshotSchema.parse({
  machineId: "00000000-0000-4000-8000-000000000001",
  agentId: "00000000-0000-4000-8000-000000000002",
  bootId: "00000000-0000-4000-8000-000000000003",
  sequence: 1,
  observedAt,
  probeStatus: "complete",
  sessionsComplete: true,
  sessions: [],
  activeInteraction: false,
  resources: {
    cpuPercent: 2,
    memoryUsedBytes: 1,
    memoryTotalBytes: 2,
  },
  unmanagedActivityHold: false,
  errorCodes: [],
});

describe("Inventory host presence", () =>
{
  it("requires complete host enumeration and fresh timestamps for absence", () =>
  {
    const snapshot: HostSnapshot = hostSnapshotSchema.parse(base);
    const receivedAtMs: number = Date.parse(observedAt);

    expect(classifyHumanPresence(snapshot)).toBe("absent");
    expect(
      classifyFreshHumanPresence(snapshot, receivedAtMs, receivedAtMs + 1_000, 60_000),
    ).toBe("absent");
    expect(
      classifyFreshHumanPresence(snapshot, receivedAtMs, receivedAtMs + 61_000, 60_000),
    ).toBe("unknown");
  });

  it("keeps partial, failed, and unknown probes from proving absence", () =>
  {
    const partial: HostSnapshot = hostSnapshotSchema.parse({
      ...base,
      probeStatus: "partial",
      sessionsComplete: false,
      resources: null,
      unmanagedActivityHold: null,
      errorCodes: ["session_probe_failed"],
    });
    const failed: HostSnapshot = hostSnapshotSchema.parse({
      ...base,
      probeStatus: "failed",
      sessionsComplete: false,
      activeInteraction: "unknown",
      resources: null,
      unmanagedActivityHold: null,
      errorCodes: ["permission_denied"],
    });

    expect(classifyHumanPresence(partial)).toBe("unknown");
    expect(classifyHumanPresence(failed)).toBe("unknown");
  });

  it("keeps interactive logins present while disconnected or locked", () =>
  {
    for (const [connection, locked] of [
      ["connected", true],
      ["disconnected", false],
      ["unknown", "unknown"],
    ] as const)
    {
      const snapshot: HostSnapshot = hostSnapshotSchema.parse({
        ...base,
        sessions: [
          {
            sessionId: "s1",
            principalRef: "redacted-subject",
            type: "console",
            connection,
            locked,
          },
        ],
      });
      expect(classifyHumanPresence(snapshot)).toBe("present");
    }
  });

  it("returns unknown for invalid, future, or stale timestamps", () =>
  {
    const snapshot: HostSnapshot = hostSnapshotSchema.parse(base);
    const receivedAtMs: number = Date.parse(observedAt);

    expect(
      classifyFreshHumanPresence(snapshot, receivedAtMs + 2, receivedAtMs + 1, 30_000),
    ).toBe("unknown");
    expect(
      classifyFreshHumanPresence(snapshot, receivedAtMs, receivedAtMs - 1, 30_000),
    ).toBe("unknown");
    expect(
      classifyFreshHumanPresence(snapshot, receivedAtMs, receivedAtMs + 30_001, 30_000),
    ).toBe("unknown");
  });
});
