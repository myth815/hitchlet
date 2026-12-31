import {
  ArtifactRepositorySchema,
  SaveArtifactSourceSchema,
} from "@hitchlet/contracts";

type RegistryRepository = {
  readonly origin: string;
  readonly repository: string;
};

/** Authorized logical aliases must resolve to the same native origin and repository. */
export function registryRepositoryIdentity(
  location: RegistryRepository,
): string {
  const origin = SaveArtifactSourceSchema.shape.origin.parse(location.origin);
  const repository = ArtifactRepositorySchema.parse(location.repository);
  return `${origin}/v2/${repository}`;
}

/**
 * Shared by publication, restore and reclaim inside the authoritative Controller.
 * An operation reserves all of its physical repositories together for its full lifetime.
 */
export class RegistryRepositoryLane {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(
    identities: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(identities)];
    const preceding = keys.map((key) => this.tails.get(key));
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    for (const key of keys) this.tails.set(key, completion);
    try {
      await Promise.all(preceding);
      return await action();
    } finally {
      complete();
      for (const key of keys) {
        if (this.tails.get(key) === completion) this.tails.delete(key);
      }
    }
  }
}
