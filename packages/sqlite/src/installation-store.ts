import type { Storage } from "./index.js";

/** Installed controller identity and current durable execution epoch. */
export interface InstallationIdentity {
  readonly installationId: string;
  readonly controllerEpoch: number;
}

interface InstallationRow {
  readonly installation_id: string;
  readonly controller_epoch: bigint | number;
}

/** SQLite implementation for controller identity and startup fencing. */
export class SQLiteInstallationStore {
  /**
   * Connects to the serving SQLite worker.
   * @param database - Shared worker connection for this installation.
   */
  public constructor(private readonly database: Pick<Storage, "get" | "run">) {}

  /**
   * Reads the identity and epoch from the same ledger row.
   * @returns Installed identity, or undefined before initialization.
   */
  public async read(): Promise<InstallationIdentity | undefined> {
    const row: InstallationRow | undefined =
      await this.database.get<InstallationRow>(
        "SELECT installation_id,controller_epoch FROM installations WHERE singleton=1",
      );
    return (
      row && {
        installationId: row.installation_id,
        controllerEpoch: Number(row.controller_epoch),
      }
    );
  }

  /** Reads the saved device-facing address of this installation. */
  public async controllerOrigin(): Promise<string | null | undefined> {
    const row = await this.database.get<{ controller_origin: string | null }>(
      "SELECT controller_origin FROM installations WHERE singleton=1",
    );
    return row?.controller_origin;
  }

  /** Replaces the saved address. A null value restores the deployment default. */
  public async setControllerOrigin(
    origin: string | null,
  ): Promise<string | null | undefined> {
    const row = await this.database.get<{ controller_origin: string | null }>(
      "UPDATE installations SET controller_origin=? WHERE singleton=1 RETURNING controller_origin",
      [origin],
    );
    return row?.controller_origin;
  }

  /**
   * Claims a new execution epoch for a serving process.
   * @returns Resolves when the epoch has advanced.
   */
  public async advanceControllerEpoch(): Promise<void> {
    await this.database.run(
      "UPDATE installations SET controller_epoch=controller_epoch+1 WHERE singleton=1",
    );
  }
}
