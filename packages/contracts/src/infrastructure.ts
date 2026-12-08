import { z } from "zod";
import { ResourceAmountsSchema } from "./schemas.js";
import type { ConsumerInputSchema } from "./management.js";

/** Durable Consumer identity for environments operated by Hitchlet itself. */
export const HITCHLET_PLATFORM_CONSUMER_ID: string =
  "32d0756d-34ee-42e3-96bb-467871be0f01";
/** Lifecycle policy applied to Hitchlet's own environment leases. */
export const HITCHLET_PLATFORM_EXPIRY_POLICY_ID: string =
  "32d0756d-34ee-42e3-96bb-467871be0f02";
/** Default duration for a Hitchlet-managed Environment lease. */
export const HITCHLET_PLATFORM_LEASE_SECONDS: number = 86_400;
/** Maximum supported duration for a Hitchlet-managed Environment lease. */
export const HITCHLET_PLATFORM_MAX_LEASE_SECONDS: number = 31_536_000;
/** Time allowed to deliver a platform Ubuntu VM. */
export const HYPERV_UBUNTU_PROVISIONING_SECONDS: number = 900;

/** Identity and initial policy installed for the Hitchlet service Consumer. */
export interface HitchletPlatformConsumer {
  /** Stable identity used to hold the platform's Tickets. */
  readonly id: string;
  /** Initial authorization and quota, preserved if the Consumer already exists. */
  readonly profile: ReturnType<typeof ConsumerInputSchema.parse>;
  /** Display name of the Consumer's default expiry policy. */
  readonly expiryPolicyName: string;
}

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
    leaseSeconds: z
      .number()
      .int()
      .min(1)
      .max(HITCHLET_PLATFORM_MAX_LEASE_SECONDS)
      .optional(),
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
    name: z.string().trim().min(1).max(120),
    reserve: ResourceAmountsSchema,
  })
  .strict();

/** Projects the host claim, native guest identity and child pool for an administrator. */
export const HyperVUbuntuViewSchema = z
  .object({
    allocationId: id,
    ticketId: id.nullable(),
    leaseId: id.nullable(),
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
