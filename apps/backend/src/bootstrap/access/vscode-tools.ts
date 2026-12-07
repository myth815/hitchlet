import {
    VsCodeTools as PortableVsCodeTools,
    type MountVsCodeAtRuntime,
} from "@hitchlet/tooling";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteVsCodeActivationStore } from "@hitchlet/sqlite/tooling";

export { ToolMountUnconfirmed, type MountVsCodeAtRuntime, type VsCodeRuntimeTarget } from "@hitchlet/tooling";

/** Assembles portable tooling with the Hitchlet lease and operation ledger. */
export class VsCodeTools extends PortableVsCodeTools
{
    /**
     * Creates a tool mount workflow backed by the current serving ledger.
     * @param storage - Hitchlet database used by the original Ticket and lease.
     * @param digest - Digest of the registered tool package.
     * @param attach - Verified Runtime callback for this deployment.
     */
    public constructor(storage: Storage, digest: string, attach: MountVsCodeAtRuntime)
    {
        super(new SQLiteVsCodeActivationStore(storage), digest, attach);
    }
}
