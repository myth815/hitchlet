import {
  AcRecoverySchema,
  DeviceHostStateSchema,
  WolInterfacesSchema,
} from "./energy.js";
import { ProfileSampleSchema } from "./lease-monitoring.js";
import { z } from "zod";
import { DockerEngineInstallConflictSchema } from "./engine-deployment.js";

const id = z.uuid();
const port = z.number().int().min(1).max(65535);
const ipv4 = z.ipv4();
const sshPublicKey = z
  .string()
  .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/)
  .max(120);
export const HostManagedAccountSchema = z
  .object({
    username: z
      .string()
      .regex(/^hitchlet(?:-[2-9][0-9]*|-1[0-9]+)?$/)
      .max(20),
    platform: z.enum(["linux", "macos", "windows"]),
    principal: z.string().regex(/^[A-Za-z0-9-]{1,96}$/),
    marker: id,
  })
  .strict();

export const HostCleanupTargetSchema = z
  .object({
    identity: id,
    publicKeys: z.array(sshPublicKey),
    account: HostManagedAccountSchema.nullable(),
  })
  .strict();

const hostRetirementMode = z.enum(["normal", "force"]);
export const HostRetirementRequestSchema = z
  .object({ mode: hostRetirementMode })
  .strict();
export const HostRetirementSchema = z
  .object({
    machineId: id,
    name: z.string(),
    mode: hostRetirementMode.nullable(),
    state: z.enum(["registered", "draining", "retired"]),
    affectedTickets: z.array(id),
    pendingAllocations: z.number().int().nonnegative(),
    deviceService: z.literal(true).optional(),
    remoteSsh: z.literal(true).optional(),
  })
  .strict();
export const HostRetirementsSchema = z.array(HostRetirementSchema);

export type HostManagedAccount = z.infer<typeof HostManagedAccountSchema>;
export type HostCleanupTarget = z.infer<typeof HostCleanupTargetSchema>;
export type HostRetirementMode = z.infer<typeof hostRetirementMode>;
export type HostRetirement = z.infer<typeof HostRetirementSchema>;
export const MachineDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));

export const HostEnrollmentAttachmentSchema = z
  .object({
    identity: id,
    name: MachineDisplayNameSchema.optional(),
    host: ipv4,
    port,
    hostKey: sshPublicKey,
    account: HostManagedAccountSchema.optional(),
  })
  .strict();

export const HostInventorySnapshotSchema = z
  .object({
    name: MachineDisplayNameSchema,
    os: z.enum(["linux", "macos", "windows"]),
    version: z.string().min(1).max(160),
    architecture: z.enum(["amd64", "arm64"]),
    cpu: z.string().min(1).max(240),
    physicalCores: z.number().int().positive().max(65536).optional(),
    logicalCpu: z.number().int().positive().max(65536),
    memoryMiB: z.number().int().positive().safe(),
    diskMiB: z.number().int().nonnegative().safe(),
    addresses: z.array(z.string().max(128)).max(64),
    acRecovery: AcRecoverySchema.optional(),
    wolInterfaces: WolInterfacesSchema.optional(),
    backends: z.array(z.enum(["docker", "hyperv", "tart", "kvm"])).max(4),
    collectedAt: z.iso.datetime(),
    dockerEngines: z
      .array(
        z
          .object({
            nativeId: z.string().min(1).max(128),
            version: z.string().min(1).max(80),
            source: z.string().min(1).max(80),
            systemPackage: z.boolean().optional(),
            containerOS: z.enum(["linux", "windows"]).optional(),
          })
          .strict(),
      )
      .max(32)
      .optional(),
  })
  .strict();

export const DeviceEngineInventorySchema = HostInventorySnapshotSchema.pick({
  backends: true,
  dockerEngines: true,
});
export type DeviceEngineInventory = z.infer<typeof DeviceEngineInventorySchema>;

const deviceProfile = z
  .object({
    revision: z.number().int().positive(),
    intervalSeconds: z.number().int().min(1).max(60),
  })
  .strict();
export const DeviceProfileSampleSchema = z
  .object({
    revision: deviceProfile.shape.revision,
    bootId: z.uuid(),
    uptimeMs: z.number().int().nonnegative(),
    metrics: ProfileSampleSchema.omit({ observedAtMs: true }),
  })
  .strict();
export type DeviceProfileSample = z.infer<typeof DeviceProfileSampleSchema>;

/** Go agents send a sync every ten seconds. Three missed exchanges expire live evidence. */
export const deviceSyncIntervalMs = 10_000;
export const deviceSyncTimeoutMs = 3 * deviceSyncIntervalMs;
export const DeviceChannelMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("hello"),
      host: DeviceHostStateSchema.optional(),
      identity: z.uuid(),
      name: MachineDisplayNameSchema.optional(),
      inventory: HostInventorySnapshotSchema,
      commands: z
        .array(
          z
            .string()
            .regex(/^[a-z]+(?:\.[a-z]+)+$/)
            .max(80),
        )
        .max(64)
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("sync"),
      host: DeviceHostStateSchema.optional(),
      engines: DeviceEngineInventorySchema.optional(),
      profile: DeviceProfileSampleSchema.optional(),
    })
    .strict(),
]);
export const DeviceDockerAttachSchema = z
  .object({
    engineId: z.string().trim().min(1).max(128),
  })
  .strict();
export const DeviceDockerBindingSchema = z
  .object({ connectionId: id, nodeId: id })
  .strict();

export const DeviceStreamReadySchema = z
  .object({ type: z.literal("stream.ready"), id: z.uuid() })
  .strict();

export const DeviceDockerOpenSchema = z
  .object({
    type: z.literal("docker.open"),
    id,
    engineId: z.string().min(1).max(128),
  })
  .strict();

export const DeviceDockerInstallSchema = z
  .object({
    operationId: id,
  })
  .strict();
export const DockerDesktopPlatformSchema = z.enum(["macos", "windows"]);
export const DockerDesktopArchitectureSchema = z.enum(["amd64", "arm64"]);
export const DockerDesktopArtifactSchema = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().positive().safe(),
  })
  .strict();
export const DeviceDockerDesktopInstallSchema =
  DeviceDockerInstallSchema.extend({
    artifact: DockerDesktopArtifactSchema,
  });

export const DeviceDockerInstallResultSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("ready"),
      nativeId: z.string().min(1).max(128),
      version: z.string().min(1).max(100),
      managed: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("pending"),
      issue: z.literal("docker_desktop_needs_start").optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("failed"),
      issue: DockerEngineInstallConflictSchema.optional(),
    })
    .strict(),
]);

export const DeviceDockerDiskSchema = z
  .object({
    engineId: z.string().min(1).max(128),
  })
  .strict();
export const DeviceDockerDiskResultSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("ready"),
      root: z.string().startsWith("/"),
      availableMiB: z.number().int().nonnegative(),
      observedAtMs: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ type: z.literal("failed") }).strict(),
]);

export const DeviceChannelStateSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("state"),
      machineId: z.uuid(),
      admission: z.enum(["enabled", "disabled", "draining"]),
      profile: deviceProfile.optional(),
      cleanupOnly: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal("retired") }).strict(),
  z.object({ type: z.literal("denied") }).strict(),
]);
export type DeviceChannelState = z.infer<typeof DeviceChannelStateSchema>;

export const DeviceInventorySchema = z
  .object({
    snapshot: HostInventorySnapshotSchema,
    lastSeenAtMs: z.number().int().nonnegative(),
  })
  .strict();

/** Origin used for both the enrollment binary download and the device connection. */
export const HostEnrollmentOriginSchema = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
});

export const DeviceCredentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const DeviceCertificateSchema = z
  .string()
  .max(8192)
  .regex(
    /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/u,
  );
export const DeviceSshEnrollmentSchema = z
  .object({
    host: z
      .string()
      .trim()
      .max(253)
      .refine(
        (value) =>
          ipv4.safeParse(value).success ||
          z.hostname().safeParse(value).success ||
          z.ipv6().safeParse(value).success,
      ),
    port,
    servicePort: port,
    username: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[^\x00-\x1f\x7f]+$/u),
    name: MachineDisplayNameSchema.optional(),
    fingerprint: z
      .string()
      .regex(/^SHA256:[A-Za-z0-9+/]{43}$/u)
      .optional(),
    auth: z.discriminatedUnion("type", [
      z
        .object({
          type: z.literal("password"),
          password: z
            .string()
            .min(1)
            .max(1024)
            .regex(/^[^\r\n\x00]+$/u),
        })
        .strict(),
      z
        .object({
          type: z.literal("key"),
          privateKey: z.string().min(1).max(32768),
          passphrase: z.string().max(1024).optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export const DeviceSshEnrollmentResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("verify"), fingerprint: z.string() }).strict(),
  z
    .object({
      status: z.literal("installed"),
      identity: id,
      origin: HostEnrollmentOriginSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("failed"),
      stage: z.enum([
        "ssh",
        "host_changed",
        "platform",
        "upload",
        "install",
        "pair",
      ]),
    })
    .strict(),
]);
export type DeviceSshEnrollment = z.infer<typeof DeviceSshEnrollmentSchema>;
export type DeviceSshEnrollmentResult = z.infer<
  typeof DeviceSshEnrollmentResultSchema
>;
const nodeInitiated = z.object({ direction: z.literal("device") }).strict();
const controllerInitiated = z
  .object({
    direction: z.literal("controller"),
    origin: HostEnrollmentOriginSchema,
  })
  .strict();

/** Administrator input for one device. Subsequent address edits can retain its installed credential. */
export const DeviceConnectionInputSchema = z.discriminatedUnion("direction", [
  nodeInitiated,
  controllerInitiated.extend({ credential: DeviceCredentialSchema.optional() }),
]);
/** Portable declaration produced by the installed device. */
export const DeviceConnectionDeclarationSchema = z.discriminatedUnion(
  "direction",
  [
    nodeInitiated.extend({ identity: id }),
    controllerInitiated.extend({
      identity: id,
      credential: DeviceCredentialSchema.optional(),
    }),
  ],
);
/** Private response from an SSH-installed managed listener. */
export const ManagedDeviceDeclarationSchema = controllerInitiated.extend({
  identity: id,
  credential: DeviceCredentialSchema,
  certificate: DeviceCertificateSchema,
});
/** Only public connection facts are returned to management clients. */
export const DeviceDialAddressSchema = controllerInitiated.extend({
  identity: id,
  status: z.enum(["waiting", "online"]).optional(),
});
export const DeviceConnectionViewSchema = z.discriminatedUnion("direction", [
  nodeInitiated.extend({ identity: id }),
  DeviceDialAddressSchema,
]);
export type DeviceConnectionInput = z.infer<typeof DeviceConnectionInputSchema>;
export type DeviceConnectionDeclaration = z.infer<
  typeof DeviceConnectionDeclarationSchema
>;
export type DeviceConnectionView = z.infer<typeof DeviceConnectionViewSchema>;
export type DeviceDialAddress = z.infer<typeof DeviceDialAddressSchema>;

export const ControllerAddressInputSchema = z
  .object({ origin: HostEnrollmentOriginSchema.nullable() })
  .strict();

export const ControllerAddressSettingsSchema =
  ControllerAddressInputSchema.extend({
    deploymentOrigin: HostEnrollmentOriginSchema.nullable(),
  }).strict();

export const HostEnrollmentSetupSchema = z
  .object({
    scripts: z.object({ sh: z.url(), cmd: z.url() }).strict().optional(),
    deviceOrigin: HostEnrollmentOriginSchema.optional(),
    cleanup: z.object({ sh: z.url(), cmd: z.url() }).strict().optional(),
  })
  .strict();

export type HostEnrollmentAttachment = z.infer<
  typeof HostEnrollmentAttachmentSchema
>;
export type HostInventorySnapshot = z.infer<typeof HostInventorySnapshotSchema>;
