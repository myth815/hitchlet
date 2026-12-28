import { join } from "node:path";
import type { DeviceSshEnrollment } from "@hitchlet/contracts/admin";
import { deployDevice } from "@hitchlet/provider-ssh";
import { deviceKeyBinding, type DeviceAuthority } from "./authority.js";

/** Exchange the device request on the deployment session. Only the stable
 * binding and address reach enrollment. */
export function sshDeployment(options: {
  directory: string | undefined;
  authority: (() => Promise<DeviceAuthority>) | undefined;
  installationId: () => Promise<string>;
  allowFirstUse: boolean;
}) {
  const { directory, authority } = options;
  return async (input: DeviceSshEnrollment) => {
    if (!directory)
      return { status: "failed" as const, stage: "upload" as const };
    if (!authority)
      return { status: "failed" as const, stage: "install" as const };
    return deployDevice(
      input,
      await options.installationId(),
      (os, arch) =>
        join(
          directory,
          "hitchlet-" + os + "-" + arch + (os === "windows" ? ".exe" : ""),
        ),
      options.allowFirstUse,
      async (request) => {
        const material = await (await authority()).device(request, input.host);
        return { material, binding: deviceKeyBinding(material.certificate) };
      },
    );
  };
}
