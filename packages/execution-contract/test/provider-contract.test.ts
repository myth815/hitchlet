import { expect, expectTypeOf, it } from "vitest";
import { projectWorkload } from "@hitchlet/execution-contract";
import type {
  ExecutionPort,
  Inspection,
  ProvisionPlan,
  ReadyReceipt,
} from "@hitchlet/execution-contract";

it("gives standalone providers the plan and evidence types", () => {
  expectTypeOf<ExecutionPort["inspect"]>().parameters.toEqualTypeOf<
    [ProvisionPlan]
  >();
  expectTypeOf<ExecutionPort["inspect"]>().returns.toEqualTypeOf<
    Promise<Inspection>
  >();
  expectTypeOf<ExecutionPort["ready"]>().returns.toEqualTypeOf<
    Promise<ReadyReceipt>
  >();
});

it("selects the sole project workload by role, requiring the complete pair in a group", () => {
  const single = { kind: "container", ownership: "owned", id: "one" };
  const w = { ...single, details: { memberName: "workload" } };
  const g = { ...single, id: "two", details: { memberName: "gateway" } };
  expect(projectWorkload([single])).toBe(single);
  expect(projectWorkload([g, { ...single, kind: "network" }, w])).toBe(w);
  for (const objects of [
    [w],
    [g],
    [g, g],
    [w, { ...g, id: w.id }],
    [w, g, single],
    [single, g],
  ]) {
    expect(projectWorkload(objects)).toBeUndefined();
  }
});
