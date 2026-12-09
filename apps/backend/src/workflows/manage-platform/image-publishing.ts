import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { Storage } from "@hitchlet/sqlite";
import type { TartFactsForRevision } from "../../bootstrap/providers/runtime/runtime-credentials.js";
import { tartTemplateProofMatches } from "@hitchlet/provider-tart";
import {
  ImagePublicationService as ImagePublicationUseCase,
  type ImagePublicationProofTarget,
} from "@hitchlet/images";
import { SQLiteImagePublicationStore } from "@hitchlet/sqlite/images";

export class ImagePublishingService {
  private readonly store: SQLiteImagePublicationStore;
  private readonly publication: ImagePublicationUseCase<unknown>;
  constructor(
    db: Storage,
    now = Date.now,
    private readonly tartFactsForRevision?: TartFactsForRevision,
    private readonly hyperVFactsForRevision?: import("../../bootstrap/providers/runtime/runtime-credentials.js").HyperVFactsForRevision,
    private readonly dockerFactsForRevision?: (
      revisionId: string,
    ) => Promise<import("@hitchlet/contracts/admin").DirectDockerEvidence>,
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
    if (target.backendKind !== "docker") return false;
    try {
      if (target.expected.transport !== "ssh") return false;
      const live = await this.dockerFactsForRevision?.(
        target.connectionRevisionId,
      );
      if (!live) return false;
      return (
        [
          "engineId",
          "dockerVersion",
          "os",
          "architecture",
          "apiVersion",
          "minimumApiVersion",
        ] as const
      ).every(
        (key) =>
          (key in live ? Reflect.get(live, key) : undefined) ===
          target.expected[key],
      );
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
