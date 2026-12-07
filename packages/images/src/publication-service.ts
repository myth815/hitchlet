import type {
  ImagePublicationBatch,
  ImagePublicationOption,
  ImagePublicationProofTarget,
  ImagePublicationReceipt,
  ImagePublicationStore,
} from "./publication-qualification.js";
import { ImagePublicationQualification } from "./publication-qualification.js";

/** Coordinates evidence selection, live provider proof, and atomic publication. */
export class ImagePublicationService<Token>
{
  /** Qualification policy used to select the first eligible proof per artifact. */
  private readonly qualification: ImagePublicationQualification =
    new ImagePublicationQualification();

  /** Creates the use case with persistence and live-proof ports.
   * @param store - Adapter that reads eligible proof facts and commits with CAS.
   * @param verifyRuntime - Provider-specific proof of the currently selected artifact.
   * @param now - Controller time in epoch milliseconds.
   */
  public constructor(
    private readonly store: ImagePublicationStore<Token>,
    private readonly verifyRuntime: (
      target: ImagePublicationProofTarget,
    ) => Promise<boolean>,
    private readonly now: () => number = Date.now,
  )
  {}

  /** Publishes a version only after every artifact has current evidence and live proof.
   * @param versionId - Image version to publish.
   * @param expectedEntityVersion - Version observed by the caller.
   * @returns The published version receipt, or undefined when evidence/proof changed.
   */
  public async publish(
    versionId: string,
    expectedEntityVersion: number,
  ): Promise<
    ImagePublicationReceipt | undefined
  >
  {
    const prepared: ImagePublicationBatch<Token> | undefined =
      await this.store.preparePublication(
      versionId,
      expectedEntityVersion,
    );
    if (!prepared)
    {
      return undefined;
    }
    const selected: Token[] = [];
    for (const group of prepared.groups)
    {
      let selectedOption: ImagePublicationOption<Token> | undefined;
      for (const option of group.options)
      {
        if (
          this.qualification.isEligible(
            option.candidate,
            versionId,
            this.now(),
          )
        )
        {
          selectedOption = option;
          break;
        }
      }
      if (!selectedOption)
      {
        return undefined;
      }
      if (!(await this.verifyRuntime(selectedOption.target)))
      {
        return undefined;
      }
      selected.push(selectedOption.token);
    }
    return this.store.commitPublication(prepared.token, selected);
  }
}
