import { z } from "zod";
import { ResourceAmountsSchema } from "./schemas.js";

const id = z.uuid();
const amounts = z
  .object({
    cpuMillis: z.number().int().nonnegative(),
    memoryMiB: z.number().int().nonnegative(),
    scratchMiB: z.number().int().nonnegative(),
  })
  .strict();

/** Requests a platform-owned Linux Hyper-V VM using a registered artifact. */
export const HyperVUbuntuRequestSchema = z
  .object({
    nodeId: id,
    imageVersionId: id,
    networkProfileId: id,
    capacity: ResourceAmountsSchema.refine(
      (value) =>
        value.cpuMillis >= 1_000 &&
        value.cpuMillis % 1_000 === 0 &&
        value.memoryMiB > 0 &&
        value.scratchMiB > 0,
    ),
  })
  .strict();

/** Attaches the verified guest Docker Engine and sets aside capacity for Ubuntu. */
export const HyperVUbuntuDockerRequestSchema = z
  .object({
    connectionId: id,
    name: z.string().trim().min(1).max(120),
    reserve: ResourceAmountsSchema,
  })
  .strict();

/** Projects the host claim, native guest identity and child pool for an administrator. */
export const HyperVUbuntuViewSchema = z
  .object({
    allocationId: id,
    generation: z.number().int().positive(),
    nodeId: id,
    machineId: id,
    provisionOperationId: id,
    phase: z.enum([
      "preparing",
      "running",
      "draining",
      "releasing",
      "released",
      "blocked",
    ]),
    provisionDiagnostic: z.string().nullable(),
    rootClaim: amounts,
    rootPoolId: id,
    guest: z
      .object({
        vmId: id,
        guestSystemUuid: id,
        engineId: z.string().min(1),
      })
      .strict()
      .nullable(),
    docker: z
      .object({
        nodeId: id,
        poolId: id,
        total: amounts,
        reserve: amounts,
        inUse: amounts,
      })
      .strict()
      .nullable(),
  })
  .strict();

export type HyperVUbuntuRequest = z.infer<typeof HyperVUbuntuRequestSchema>;
export type HyperVUbuntuDockerRequest = z.infer<
  typeof HyperVUbuntuDockerRequestSchema
>;
export type HyperVUbuntuView = z.infer<typeof HyperVUbuntuViewSchema>;
