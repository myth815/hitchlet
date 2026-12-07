import { hyperVTemplateProofMatches } from "../../inventory/capabilities/hyperv-facts.js";
import type { PortainerProbe } from "@hitchlet/provider-portainer";
import { ApplicationError } from "../../common/application-error.js";
import type { Storage } from "../../persistence/index.js";
import type { TartFactsForRevision } from "../../execution/adapters/runtime/runtime-credentials.js";
import { tartTemplateProofMatches } from "../../inventory/capabilities/tart-facts.js";
import {
  ImagePublicationService as ImagePublicationUseCase,
  type ImagePublicationProofTarget,
} from "@hitchlet/images";
import { SQLiteImagePublicationStore } from "../storage/image-publication-store.js";

export class ImagePublishingService {
  private readonly store: SQLiteImagePublicationStore;
  private readonly publication: ImagePublicationUseCase<unknown>;
  constructor(
    db: Storage,
    private readonly probe: PortainerProbe,
    now = Date.now,
    private readonly readSecret?: (versionRef: string) => Promise<string>,
    private readonly tartFactsForRevision?: TartFactsForRevision,
    private readonly hyperVFactsForRevision?: import("../../execution/adapters/runtime/runtime-credentials.js").HyperVFactsForRevision,
  ) {
    this.store = new SQLiteImagePublicationStore(db, now);
    this.publication = new ImagePublicationUseCase(
      this.store,
      this.verifyRuntime.bind(this),
      now,
    );
  }
  async publish(versionId: string, expectedEntityVersion: number) {
    const result = await this.publication.publish(
      versionId,
      expectedEntityVersion,
    );
    if (!result) throw new ApplicationError("conflict");
    return result;
  }

  private async verifyRuntime(
    target: ImagePublicationProofTarget,
  ): Promise<boolean> {
    if (target.backendKind === "tart") {
      if (!this.tartFactsForRevision) return false;
      try {
        const facts = await this.tartFactsForRevision({
          installationId: target.installationId,
          runtimeIdentityId: target.runtimeIdentityId,
          connectionRevisionId: target.connectionRevisionId,
          nodeId: target.nodeId,
          config: target.config,
        });
        return tartTemplateProofMatches(facts, {
          nativeRuntimeNamespaceId: target.nativeRuntimeNamespaceId,
          artifactRef: target.artifactRef,
          digest: target.digest,
          architecture: target.architecture,
          guestOs: target.guestOs,
        });
      } catch {
        return false;
      }
    }
    if (target.backendKind === "hyperv") {
      if (!this.hyperVFactsForRevision) return false;
      try {
        const facts = await this.hyperVFactsForRevision({
          installationId: target.installationId,
          runtimeIdentityId: target.runtimeIdentityId,
          connectionRevisionId: target.connectionRevisionId,
          nodeId: target.nodeId,
          config: target.config,
        });
        return hyperVTemplateProofMatches(facts, {
          nativeRuntimeNamespaceId: target.nativeRuntimeNamespaceId,
          artifactRef: target.artifactRef,
          digest: target.digest,
          architecture: target.architecture,
          guestOs: target.guestOs,
        });
      } catch {
        return false;
      }
    }
    // Other native backends require their own live template/runtime proof.
    // In particular, a Hyper-V draft is not a Docker Engine to probe.
    if (target.backendKind !== "portainer" || !this.readSecret) return false;
    try {
      const live = await this.probe({
        endpointUrl: target.endpointUrl,
        environmentId: target.environmentId,
        apiKey: await this.readSecret(target.secretVersionRef),
      });
      return (
        [
          "engineId",
          "dockerVersion",
          "portainerVersion",
          "os",
          "architecture",
          "apiVersion",
          "minimumApiVersion",
        ] as const
      ).every((key) => live[key] === target.expected[key]);
    } catch {
      return false;
    }
  }
  moveAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expectedVersion: number,
  ) {
    return this.store.moveAlias(imageId, alias, versionId, expectedVersion);
  }
}
