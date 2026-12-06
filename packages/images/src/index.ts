export {
  ImageCachePortError,
  type ImageCacheExecutionPort,
  type LocalImageInspection,
    type PresentLocalImageInspection,
} from "./cache/image-cache-port.js";
export {
  ImageCacheWorker,
  type CacheCapacityEvidence,
  type ImageCacheCapacityGuard,
    type ImageCacheReconcileResult,
  type ImageCacheOperationStore,
} from "./cache/image-cache-worker.js";
export type {
  ClaimedImageCacheOperation,
  ImageCacheDiagnostic,
  ImageCacheOperationKind,
  ImageCacheOperationReceipt,
} from "./cache/types.js";
export {
  dockerImageReferencePath,
  supportsDockerDistributionPlatform,
} from "./catalog/docker-image-reference.js";
export { supportsNodeSshRecipe } from "./catalog/docker-recipe.js";
