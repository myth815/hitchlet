/**
 * Checks whether a Node runtime observation is current.
 *
 * @param observedAtMs - Controller time of the latest observation, when known.
 * @param now - Controller time used to evaluate the observation.
 * @returns Whether the timestamp is within the two-minute Node lease.
 * @remarks Host presence is evaluated under its own shorter observation protocol.
 */
export function isNodeObservationFresh(
  observedAtMs: number | null,
  now: number,
): boolean {
  return (
    observedAtMs !== null &&
    Number.isSafeInteger(observedAtMs) &&
    Number.isSafeInteger(now) &&
    observedAtMs <= now &&
    now - observedAtMs < 120_000
  );
}
