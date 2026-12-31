import { z } from "zod";

/** Only the operation payload may contain an ephemeral enrollment credential. */
export const guestProjectTargetSchema = z
  .object({
    origin: z.url().refine((value) => {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && value === url.origin;
    }),
    hostname: z.string().regex(/^h-[a-f0-9]{32}$/),
  })
  .strict();
export const guestProjectRequestSchema = guestProjectTargetSchema
  .extend({
    setupKey: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
  })
  .strict();
export const guestProjectProofSchema = z
  .object({
    address: z.ipv4(),
    publicKey: z.string().min(8).max(128),
    fqdn: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9.-]+$/),
  })
  .strict();
export const guestProjectReceiptSchema = guestProjectTargetSchema
  .extend({ proof: guestProjectProofSchema })
  .strict();
export type GuestProjectRequest = z.infer<typeof guestProjectRequestSchema>;
export type GuestProjectProof = z.infer<typeof guestProjectProofSchema>;
export type GuestProjectReceipt = z.infer<typeof guestProjectReceiptSchema>;
