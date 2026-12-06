import {
  planCompute as assembleComputePlan,
  type ComputePlan,
  type ComputeSelection,
} from "@hitchlet/resources/compute";
import type { ExecutionMode } from "../../execution/dispatch/execution-registry.js";

/** Compute inputs with the already selected Hitchlet execution mode. */
type BackendComputeSelection = Omit<ComputeSelection, "kind"> &
  Readonly<{ mode: ExecutionMode }>;

/**
 * Plans the compute portion of a provision operation.
 * @param input - Frozen artifact metadata, limits, and backend execution mode.
 * @returns The compute inputs for the provider.
 */
export function planCompute(input: BackendComputeSelection): ComputePlan {
  const { mode, ...selection } = input;
  return assembleComputePlan({
    ...selection,
    kind: mode === "tart" || mode === "hyperv" ? "vm" : "container",
  });
}
