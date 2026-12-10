import { z } from "zod";

const id = z.string().uuid();
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const leaseProfileReplayWindowMs = 60_000;
export const leaseProfileRenewalBudgetMs = 8_000;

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
    sampleAgeMs: integer.optional(),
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

/** One native Docker memory event. */
export const RuntimeProfileOomSchema = z
  .object({ observedAtMs: integer, exitCode: integer.optional() })
  .strict();
export const RuntimeProfileOomV2Schema = RuntimeProfileOomSchema.extend({
  sampleClockMs: integer.optional(),
});
const RuntimeProfileOomV3Schema = RuntimeProfileOomV2Schema.extend({
  nanoRemainder: integer.max(999_999).optional(),
});
export type RuntimeProfileOom = z.infer<typeof RuntimeProfileOomV3Schema>;

/** Fixed action on the same authenticated Docker Runtime transport used for the tool mount. */
export const RuntimeLeaseProfileV1Schema = z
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
export const RuntimeLeaseProfileSchema = RuntimeLeaseProfileV1Schema.extend({
  controllerNowMs: integer.optional(),
  stopAtMs: integer.optional(),
});
export const RuntimeLeaseProfileV3Schema = RuntimeLeaseProfileSchema.extend({
  terminalAck: id.optional(),
});
export type RuntimeLeaseProfile = z.infer<typeof RuntimeLeaseProfileV3Schema>;

export const RuntimeLeaseProfileV1ReceiptSchema = z
  .object({
    state: z.enum(["off", "starting", "running", "disconnected", "stopping"]),
    cursor: ProfileCursorSchema.optional(),
    samples: z.array(ProfileFrameSchema).max(120),
    oom: RuntimeProfileOomSchema.optional(),
  })
  .strict();

export const RuntimeLeaseProfileV2ReceiptSchema =
  RuntimeLeaseProfileV1ReceiptSchema.omit({ oom: true }).extend({
    runtimeNowMs: integer.optional(),
    sampleClockMs: integer.optional(),
    sampleCenterOffsetMs: z.number().int().optional(),
    ooms: z.array(RuntimeProfileOomV2Schema).max(256).optional(),
  });
export const RuntimeLeaseProfileV3ReceiptSchema =
  RuntimeLeaseProfileV2ReceiptSchema.extend({
    ooms: z.array(RuntimeProfileOomV3Schema).max(256).optional(),
    sampleReceivedClockMs: integer.optional(),
    terminalId: id.optional(),
  });
export const RuntimeLeaseProfileReceiptSchema =
  RuntimeLeaseProfileV3ReceiptSchema.extend({
    sampleClockUpperOffsetMs: z.number().int().optional(),
  });
export type RuntimeLeaseProfileReceipt = z.infer<
  typeof RuntimeLeaseProfileReceiptSchema
>;
