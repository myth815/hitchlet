import type { HostSnapshot } from "@hitchlet/contracts/internal";

/** Human-presence conclusion represented by host observations. */
export type HumanPresence = "present" | "absent" | "unknown";

/** Classifies host session evidence for Inventory and Capacity decisions.
 * @param snapshot - Validated observation received from a Host Agent.
 * @returns Whether a person is present, absent, or cannot be determined.
 * @remarks Failed and incomplete probes cannot establish human absence.
 */
export function classifyHumanPresence(
  snapshot: HostSnapshot,
): HumanPresence
{
  if (snapshot.sessions.length > 0 || snapshot.activeInteraction === true)
  {
    return "present";
  }
  if (
    snapshot.probeStatus === "failed" ||
    !snapshot.sessionsComplete ||
    snapshot.activeInteraction === "unknown"
  )
  {
    return "unknown";
  }
  return "absent";
}

/** Rejects stale or future observations as evidence of human absence.
 * @param snapshot - Validated observation received from a Host Agent.
 * @param receivedAtMs - Controller time when the observation was received.
 * @param nowMs - Current controller time.
 * @param maximumAgeMs - Maximum age accepted by the consuming policy.
 * @returns The classified presence when fresh, or `unknown` otherwise.
 */
export function classifyFreshHumanPresence(
  snapshot: HostSnapshot,
  receivedAtMs: number,
  nowMs: number,
  maximumAgeMs: number,
): HumanPresence
{
  const observedAtMs: number = Date.parse(snapshot.observedAt);
  if (
    !Number.isFinite(observedAtMs) ||
    !Number.isSafeInteger(receivedAtMs) ||
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(maximumAgeMs) ||
    maximumAgeMs < 0 ||
    observedAtMs > receivedAtMs ||
    receivedAtMs > nowMs ||
    nowMs - receivedAtMs > maximumAgeMs ||
    nowMs - observedAtMs > maximumAgeMs
  )
  {
    return "unknown";
  }
  return classifyHumanPresence(snapshot);
}
