import { z } from "zod";

const id = z.string().uuid();
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** Settings the owner may change without replacing a running environment. */
export const LeaseMonitoringSettingsSchema = z
  .object({
    enabled: z.boolean(),
    intervalSeconds: z.number().int().min(1).max(60),
    retentionDays: z.number().int().min(1).max(30),
  })
  .strict();
export type LeaseMonitoringSettings = z.infer<
  typeof LeaseMonitoringSettingsSchema
>;

/** Current preference and last confirmed collector state. */
export const LeaseMonitoringSchema = LeaseMonitoringSettingsSchema.extend({
  available: z.boolean(),
  state: z.enum(["off", "starting", "running", "disconnected", "stopping"]),
  latestAtMs: integer.nullable(),
  cpuLimitMillis: integer.positive().nullable(),
}).strict();
export type LeaseMonitoring = z.infer<typeof LeaseMonitoringSchema>;

/** Workload counters sampled by the mounted profile tool. */
export const ProfileSampleSchema = z
  .object({
    observedAtMs: integer,
    cpuUsageMicros: integer.optional(),
    memoryBytes: integer.optional(),
    memoryLimitBytes: integer.optional(),
    diskReadBytes: integer.optional(),
    diskWriteBytes: integer.optional(),
    networkRxBytes: integer.optional(),
    networkTxBytes: integer.optional(),
    gpuUtilizationPercent: z.number().finite().min(0).max(100).optional(),
    gpuMemoryBytes: integer.optional(),
  })
  .strict();
export type ProfileSample = z.infer<typeof ProfileSampleSchema>;

export const LeaseProfileReportSchema = z
  .object({
    session: id,
    sequence: integer,
    sample: ProfileSampleSchema.optional(),
  })
  .strict();

/** A sample is ordered inside one collector process, which may be replaced during recovery. */
export const ProfileFrameSchema = z
  .object({ streamId: id, sequence: integer, sample: ProfileSampleSchema })
  .strict();
export type ProfileFrame = z.infer<typeof ProfileFrameSchema>;

export const ProfileCursorSchema = ProfileFrameSchema.pick({
  streamId: true,
  sequence: true,
});
export type ProfileCursor = z.infer<typeof ProfileCursorSchema>;

export const LeaseMonitoringHistorySchema = z
  .object({
    samples: z.array(ProfileFrameSchema),
    events: z.array(
      z
        .object({
          kind: z.literal("oom"),
          observedAtMs: integer,
          exitCode: integer.optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type LeaseMonitoringHistory = z.infer<
  typeof LeaseMonitoringHistorySchema
>;

/** Fixed action on the same authenticated Docker Runtime transport used for the tool mount. */
export const RuntimeLeaseProfileSchema = z
  .object({
    installationId: id,
    runtimeIdentityId: id,
    nativeEngineId: z.string().min(1).max(256),
    allocationId: id,
    containerId: z.string().regex(/^[a-f0-9]{64}$/u),
    generation: integer.positive(),
    sessionId: id,
    openedAtMs: integer,
    enabled: z.boolean(),
    intervalSeconds: LeaseMonitoringSettingsSchema.shape.intervalSeconds,
    cursor: ProfileCursorSchema.optional(),
  })
  .strict();
export type RuntimeLeaseProfile = z.infer<typeof RuntimeLeaseProfileSchema>;

export const RuntimeLeaseProfileReceiptSchema = z
  .object({
    state: z.enum(["off", "starting", "running", "disconnected", "stopping"]),
    cursor: ProfileCursorSchema.optional(),
    samples: z.array(ProfileFrameSchema).max(120),
    oom: z
      .object({ observedAtMs: integer, exitCode: integer.optional() })
      .strict()
      .optional(),
  })
  .strict();
export type RuntimeLeaseProfileReceipt = z.infer<
  typeof RuntimeLeaseProfileReceiptSchema
>;
