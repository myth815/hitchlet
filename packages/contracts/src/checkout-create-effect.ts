import { z } from "zod";

const checkoutSlotId = z.uuid();

/** The original create journal stores one effect per named Workspace slot. */
export const checkoutVolumeCreateEffectKeySchema = z.templateLiteral([
  "volume_checkout_",
  checkoutSlotId,
]);

export type CheckoutVolumeCreateEffectKey = z.infer<
  typeof checkoutVolumeCreateEffectKeySchema
>;

export function checkoutVolumeCreateEffectKey(
  slotId: unknown,
): CheckoutVolumeCreateEffectKey {
  return `volume_checkout_${checkoutSlotId.parse(slotId)}`;
}

export function isCheckoutVolumeCreateEffectKey(
  key: string,
): key is CheckoutVolumeCreateEffectKey {
  return checkoutVolumeCreateEffectKeySchema.safeParse(key).success;
}
