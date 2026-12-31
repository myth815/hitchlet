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
  private readonly lanes = new Map<
    string,
    { writer?: Promise<void>; readers: Set<Promise<void>> }
  >();
  constructor(
    private readonly available: (
      keys: readonly string[],
    ) => Promise<void> = async () => {},
  ) {}

  async acquire(
    identities: readonly string[],
    ordinary = true,
  ): Promise<() => void> {
    const keys = [...new Set(identities)];
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const preceding: Promise<void>[] = [];
    // Content-addressed ordinary operations may run concurrently. An exclusive
    // delete waits for all already admitted readers/writers and blocks later ones.
    const reservations = keys.map((key) => {
      const state = this.lanes.get(key) ?? {
        readers: new Set<Promise<void>>(),
      };
      this.lanes.set(key, state);
      if (state.writer) preceding.push(state.writer);
      if (ordinary) state.readers.add(completion);
      else {
        preceding.push(...state.readers);
        state.writer = completion;
      }
      return { key, state };
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      complete();
      for (const { key, state } of reservations) {
        if (ordinary) state.readers.delete(completion);
        else if (state.writer === completion) delete state.writer;
        if (
          !state.writer &&
          !state.readers.size &&
          this.lanes.get(key) === state
        )
          this.lanes.delete(key);
      }
    };
    try {
      await Promise.all(preceding);
      if (ordinary) await this.available(keys);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Raw reclaim lane may revisit its own persisted uncertainty; other paths must use acquire/use. */
  async run<T>(
    identities: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquire(identities, false);
    try {
      return await action();
    } finally {
      release();
    }
  }
  async use<T>(
    identities: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquire(identities);
    try {
      return await action();
    } finally {
      release();
    }
  }
}
