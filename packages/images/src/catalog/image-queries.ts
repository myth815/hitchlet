import type { ImageSummary, ImageVersionView } from "@hitchlet/contracts";

/** Published image IDs a consumer is allowed to see. */
export type ConsumerImageScope = "all" | readonly string[];

/** Authorized image catalog projections supplied by a persistence adapter. */
export interface ImageCatalogReadStore
{
    /**
     * Reads the consumer's published image grant.
     * @param consumerId - Authenticated consumer.
     * @returns The decoded scope, empty for a consumer without grants.
     */
    consumerImageScope(consumerId: string): Promise<ConsumerImageScope>;

    /**
     * Reads a page of published images within the granted scope.
     * @param consumerId - Authenticated consumer.
     * @param imageIds - Approved image identities.
     * @param afterId - Exclusive cursor, or null for the first page.
     * @param limit - Maximum images to read.
     * @returns Ordered, authorized summaries.
     */
    images(consumerId: string, imageIds: ConsumerImageScope, afterId: string | null, limit: number): Promise<readonly ImageSummary[]>;

    /**
     * Reads a published version and its public artifacts within the granted scope.
     * @param versionId - Exact published version identity.
     * @param consumerId - Authenticated consumer.
     * @param imageIds - Approved image identities.
     * @returns Public details, or null if this consumer cannot see the version.
     */
    imageVersion(versionId: string, consumerId: string, imageIds: ConsumerImageScope): Promise<ImageVersionView | null>;
}

/** Resolves consumer image grants before reading the published catalog. */
export class ImageQueries
{
    /**
     * Connects the authorized image projections.
     * @param store - Image catalog reads and grant facts.
     */
    public constructor(private readonly store: ImageCatalogReadStore)
    {
    }

    /**
     * Lists visible published images for the current consumer.
     * @param consumerId - Authenticated consumer.
     * @param afterId - Exclusive cursor, or null for the first page.
     * @param limit - Maximum images to read.
     * @returns Authorized published summaries.
     */
    public async images(consumerId: string, afterId: string | null, limit: number): Promise<readonly ImageSummary[]>
    {
        const scope: ConsumerImageScope = await this.store.consumerImageScope(consumerId);
        return this.store.images(consumerId, scope, afterId, limit);
    }

    /**
     * Reads one visible published image version.
     * @param consumerId - Authenticated consumer.
     * @param versionId - Exact published version identity.
     * @returns The visible version, or null.
     */
    public async imageVersion(consumerId: string, versionId: string): Promise<ImageVersionView | null>
    {
        const scope: ConsumerImageScope = await this.store.consumerImageScope(consumerId);
        return this.store.imageVersion(versionId, consumerId, scope);
    }
}
