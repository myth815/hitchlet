/** Maximum age of a Node observation, with the expiry instant excluded. */
export const NODE_OBSERVATION_MAX_AGE_MS: number = 120_000;

/**
 * Returns the exclusive validity boundary of a Node observation.
 * @param observedAtMs - Controller time of the latest observation, when known.
 * @returns The first millisecond at which this observation is stale, or null for an unknown observation.
 */
export function nodeObservationValidBefore(
  observedAtMs: number | null,
): number | null {
  return observedAtMs !== null && Number.isSafeInteger(observedAtMs)
    ? observedAtMs + NODE_OBSERVATION_MAX_AGE_MS
    : null;
}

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
  const validBeforeMs: number | null = nodeObservationValidBefore(observedAtMs);
  return (
    observedAtMs !== null &&
    validBeforeMs !== null &&
    Number.isSafeInteger(now) &&
    observedAtMs <= now &&
    now < validBeforeMs
  );
}
