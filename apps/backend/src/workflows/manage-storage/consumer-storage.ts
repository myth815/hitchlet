import type {
  CheckoutView,
  CursorPage,
  PageQuery,
  SaveReceipt,
  StorageContentStream,
  StorageExportOptions,
  StorageOperationView,
  StorageReadRequest,
  StorageReadResult,
  StorageReferenceListQuery,
  StorageReferenceView,
  StorageResourceRef,
  StorageUsage,
  StorageVersionListQuery,
  StorageVersionView,
} from "@hitchlet/contracts";

/** Owner-scoped immutable Storage operations; native replica location is never public. */
export interface ConsumerStorage {
  listVersions(
    owner: string,
    query?: StorageVersionListQuery,
  ): Promise<CursorPage<StorageVersionView>>;
  getVersion(owner: string, versionId: string): Promise<StorageVersionView>;
  listCheckouts(
    owner: string,
    query?: PageQuery,
  ): Promise<CursorPage<CheckoutView>>;
  getCheckout(owner: string, checkoutId: string): Promise<CheckoutView>;
  getOperation(
    owner: string,
    operationId: string,
  ): Promise<StorageOperationView>;
  getSaveReceipt(
    owner: string,
    operationId: string,
  ): Promise<SaveReceipt | null>;
  retry(owner: string, operationId: string): Promise<StorageOperationView>;
  usage(owner: string): Promise<StorageUsage>;
  read(owner: string, request: StorageReadRequest): Promise<StorageReadResult>;
  export(
    owner: string,
    resource: StorageResourceRef,
    options?: StorageExportOptions,
  ): Promise<StorageContentStream>;
  derive(
    owner: string,
    resource: StorageResourceRef,
    key: string,
  ): Promise<StorageReferenceView>;
  archive(
    owner: string,
    resource: StorageResourceRef,
    key: string,
  ): Promise<StorageOperationView>;
  listReferences(
    owner: string,
    query?: StorageReferenceListQuery,
  ): Promise<CursorPage<StorageReferenceView>>;
  release(
    owner: string,
    referenceId: string,
    key: string,
  ): Promise<StorageOperationView>;
}
