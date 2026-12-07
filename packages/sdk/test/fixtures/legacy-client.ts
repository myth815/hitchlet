import { HitchletClient } from "../../src/index.js";
import { TicketCommands } from "./legacy-ticket-commands.js";
import { HttpTransport, type SdkOptions } from "../../src/transport.js";

/** Uses the isolated HTTP fixture to exercise historical lower-level commands. */
export class LegacyFixtureClient extends HitchletClient {
  /** Lower-level operations only used by historical regression tests. */
  public readonly legacyTickets: TicketCommands;

  /**
   * Creates an SDK client for the in-process legacy HTTP fixture.
   * @param origin - Origin of the isolated controller.
   * @param options - Authenticated transport settings.
   */
  public constructor(origin: string, options: SdkOptions = {}) {
    super(origin, options);
    this.legacyTickets = new TicketCommands(new HttpTransport(origin, options));
  }
}
