import { z } from "zod";

export const DesktopPackSchema = z.enum([
  "basic",
  "lxqt",
  "xfce",
  "mate",
  "cinnamon",
  "plasma",
  "gnome",
]);
export type DesktopPack = z.infer<typeof DesktopPackSchema>;
