import { createContext } from "react";
import type { DesktopPack, RemoteProtocol } from "@hitchlet/sdk";

export interface RemoteSessionTab {
  readonly id: number;
  readonly target: string;
  readonly protocol: RemoteProtocol;
  readonly desktop?: DesktopPack;
  readonly startedAt: string;
  readonly status: "connecting" | "connected";
}

interface RemoteSessionTabs {
  readonly tabs: readonly RemoteSessionTab[];
  readonly focus: (id: number) => void;
}

/** The tabs owned by the current browser's Remote workspace. */
export const RemoteSessionTabsContext = createContext<RemoteSessionTabs>({
  tabs: [],
  focus: () => {},
});
