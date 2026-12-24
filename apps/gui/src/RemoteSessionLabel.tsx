import type { DesktopPack, RemoteProtocol } from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import type { RemoteSessionTab } from "./remote-session-tabs.js";

export const remoteProtocolLabels = {
  ssh: "SSH",
  vnc: "VNC",
  rdp: "RDP",
} satisfies Record<RemoteProtocol, string>;

export const desktopPackLabels = {
  basic: "Openbox",
  lxqt: "LXQt",
  xfce: "Xfce",
  mate: "MATE",
  cinnamon: "Cinnamon",
  gnome: "GNOME",
  plasma: "KDE Plasma",
} satisfies Record<DesktopPack, string>;

export function RemoteSessionLabel({
  protocol,
  desktop,
  startedAt,
}: Pick<RemoteSessionTab, "protocol" | "desktop" | "startedAt">) {
  return (
    <>
      {remoteProtocolLabels[protocol]}
      {desktop ? " · " + desktopPackLabels[desktop] : ""} ·{" "}
      <time dateTime={startedAt} title="开始时间">
        {dateLabel(startedAt)}
      </time>
    </>
  );
}
