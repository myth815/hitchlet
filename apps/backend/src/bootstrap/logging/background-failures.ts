/**
 * Builds the log fields for a failed background pass.
 * @param kind - Background lane that reported the failure.
 * @param error - Error or non-Error value from the pass.
 * @returns Structured fields for the background failure log.
 */
export function backgroundFailureLogFields(
  kind: string,
  error: unknown,
): {
  readonly kind: string;
  readonly errorName: string;
  readonly errorNames?: readonly string[];
} {
  return {
    kind,
    errorName: errorName(error),
    ...((kind === "lease" ||
      kind === "image-validation-retry" ||
      kind === "observation" ||
      kind === "cache" ||
      kind === "integrity") &&
    error instanceof AggregateError
      ? { errorNames: leafErrorNames(error) }
      : {}),
  };
}

/**
 * Reads only the existing error name field.
 * @param error - Original thrown value.
 * @returns Error name or a generic name for non-Error values.
 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

/**
 * Collects leaf error names in the order preserved by the background passes.
 * @param error - Original error or an aggregation from a background pass.
 * @returns Ordered error names without messages, stacks, or thrown values.
 */
function leafErrorNames(error: unknown): string[] {
  if (!(error instanceof AggregateError)) return [errorName(error)];
  const errors: readonly unknown[] = error.errors;
  return errors.flatMap(leafErrorNames);
}
