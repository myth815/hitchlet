import { expectTypeOf, it } from "vitest";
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
