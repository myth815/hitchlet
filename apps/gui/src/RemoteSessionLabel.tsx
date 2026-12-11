import type { RemoteProtocol } from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import type { RemoteSessionTab } from "./remote-session-tabs.js";

export const remoteProtocolLabels = {
  ssh: "SSH",
  vnc: "VNC",
  rdp: "RDP",
} satisfies Record<RemoteProtocol, string>;

export function RemoteSessionLabel({
  protocol,
  startedAt,
}: Pick<RemoteSessionTab, "protocol" | "startedAt">) {
  return (
    <>
      {remoteProtocolLabels[protocol]} ·{" "}
      <time dateTime={startedAt} title="开始时间">
        {dateLabel(startedAt)}
      </time>
    </>
  );
}
