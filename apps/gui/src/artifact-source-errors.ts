import { useCallback, useState } from "react";
import { ComputeClientError } from "@hitchlet/sdk";

const errors: Readonly<Record<string, string>> = {
  registry_auth_required: "仓库要求认证。请检查源凭据和仓库权限。",
  registry_unavailable: "无法读取 Registry 目录。请检查地址、网络和目录权限。",
  artifact_missing: "找不到这个版本，或当前凭据无权读取。",
  artifact_invalid: "远端清单与制品格式或摘要不一致。",
  artifact_unsupported: "Registry 返回了不支持的制品类型。",
  artifact_tag_conflict: "这个标签已指向另一份制品，请选新标签。",
  artifact_layer_too_large: "文件超过 Registry 的单层大小限制。",
  access_material_unavailable: "控制器的加密凭据存储不可用。",
  conflict: "源配置刚刚被修改，请重新读取后再保存。",
};

/** Reports Registry operation failures and forwards expired sessions. */
export function useArtifactSourceError(
  onUnauthorized?: (error: ComputeClientError) => void,
) {
  const [error, setError] = useState("");
  const report = useCallback(
    (failure: unknown) => {
      if (failure instanceof ComputeClientError) {
        if (failure.statusCode === 401) onUnauthorized?.(failure);
        setError(errors[failure.code] ?? failure.message);
      } else {
        setError(failure instanceof Error ? failure.message : "操作失败");
      }
    },
    [onUnauthorized],
  );
  return { error, setError, report };
}
