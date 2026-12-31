import React from "react";
import { ComputeClientError, type HitchletClient } from "@hitchlet/sdk";
import { useManagementRead } from "./ManagementUI.js";

type Admin = Pick<HitchletClient["admin"], "storageOverview">;

const volumeFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 1,
});
function volume(bytes: number) {
  return `${volumeFormat.format(bytes / 2 ** 30)} GiB`;
}

export function StorageOverview({
  client,
  onUnauthorized,
}: {
  client: Admin;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const overview = useManagementRead(
    React.useCallback(() => client.storageOverview(), [client]),
  );
  React.useEffect(() => {
    if (
      overview.failure instanceof ComputeClientError &&
      overview.failure.statusCode === 401
    )
      onUnauthorized(overview.failure);
  }, [overview.failure, onUnauthorized]);
  return (
    <section className="workbench-detail" aria-label="存储观测">
      <div className="section-title-row">
        <h2>站点容量与副本</h2>
        <button
          type="button"
          className="quiet-button"
          onClick={() => void overview.refresh()}
        >
          刷新观测 ↻
        </button>
      </div>
      {overview.error ? (
        <p role="alert">暂时无法读取存储观测，请检查授权和连接。</p>
      ) : null}
      {!overview.data && !overview.error ? (
        <p role="status">正在读取存储观测…</p>
      ) : null}
      {overview.data?.sites.length === 0 ? (
        <p className="muted">暂无站点存储观测。</p>
      ) : null}
      {overview.data?.sites.map((site) => (
        <section className="workbench-section" key={site.siteId}>
          <h3>{site.name}</h3>
          <dl className="workbench-facts">
            <div>
              <dt>物理容量</dt>
              <dd>{volume(site.capacityBytes)}</dd>
            </div>
            <div>
              <dt>已用</dt>
              <dd>{volume(site.usedBytes)}</dd>
            </div>
            <div>
              <dt>已预留</dt>
              <dd>{volume(site.reservedBytes)}</dd>
            </div>
            <div>
              <dt>站点缓存</dt>
              <dd>{volume(site.cacheBytes)}</dd>
            </div>
            <div>
              <dt>本地副本</dt>
              <dd>{site.localReplicas}</dd>
            </div>
            <div>
              <dt>归档副本</dt>
              <dd>{site.archivedReplicas}</dd>
            </div>
            <div>
              <dt>异常副本</dt>
              <dd>{site.unhealthyReplicas}</dd>
            </div>
          </dl>
        </section>
      ))}
    </section>
  );
}
