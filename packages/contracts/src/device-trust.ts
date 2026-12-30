import { DeviceChannelMessageSchema } from "./host-enrollment.js";
import { z } from "zod";
export const DeviceCertificateSchema = z
  .string()
  .max(8192)
  .regex(
    /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/u,
  );
export const DeviceTrustStateSchema = z
  .object({
    expiresAtMs: z.number().int().positive().safe(),
    authority: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();

/** Internal messages exchanged during the already authorized device installation. */
export const DeviceCertificateRequestSchema = z
  .object({
    identity: z.uuid(),
    request: z
      .string()
      .max(4096)
      .regex(
        /^-----BEGIN CERTIFICATE REQUEST-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE REQUEST-----\s*$/u,
      ),
  })
  .strict();

/** The SSH installer can request the Windows runtime in its existing reply.
 * Only the certificate request itself is passed to the signing authority. */
export const DeviceSshInstallRequestSchema =
  DeviceCertificateRequestSchema.extend({
    powerShell: z.literal(true).optional(),
  });

export const DeviceTrustMaterialSchema = z
  .object({
    installationId: z.uuid(),
    ca: DeviceCertificateSchema,
    certificate: DeviceCertificateSchema,
    managementOrigin: z.url().optional(),
  })
  .strict();
export type DeviceTrustMaterial = z.infer<typeof DeviceTrustMaterialSchema>;

export type DeviceTrustState = z.infer<typeof DeviceTrustStateSchema>;

/** Only the transport sees the renewal hint on existing hello/sync frames. */
export const DeviceWireMessageSchema = z.discriminatedUnion("type", [
  DeviceChannelMessageSchema.options[0].extend({
    trust: DeviceTrustStateSchema.optional(),
  }),
  DeviceChannelMessageSchema.options[1].extend({
    trust: DeviceTrustStateSchema.optional(),
  }),
]);
