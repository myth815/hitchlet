export * from "@hitchlet/provider-hyperv/provider";
import {
  HyperVExecutionProvider,
  type HyperVExecutionProviderOptions,
} from "@hitchlet/provider-hyperv/provider";
import { createHyperVReadinessPorts } from "@hitchlet/provider-hyperv/ssh-readiness";
import {
  ExecutionProviderDispatcher,
  type ExecutionMode,
  type ExecutionSelection,
} from "@hitchlet/execution-engine";
import type { ExecutionPort } from "@hitchlet/execution-contract";
/** Compatibility composition helper: provider behavior lives in its own package. */
export function registerHyperVExecutionProvider(
  options: Omit<HyperVExecutionProviderOptions, "ssh"> &
    Partial<Pick<HyperVExecutionProviderOptions, "ssh">>,
  other: Partial<Record<ExecutionMode, ExecutionPort>> = {},
  selection: ExecutionSelection = ["hyperv"],
) {
  const execution = new HyperVExecutionProvider({
    ...options,
    ssh: options.ssh ?? createHyperVReadinessPorts().ssh,
  });
  return {
    execution,
    dispatcher: new ExecutionProviderDispatcher(
      { ...other, hyperv: execution },
      selection,
    ),
  };
}
