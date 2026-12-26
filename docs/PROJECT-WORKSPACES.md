# 工程工作盘

申请环境时，租客可以使用默认工作目录，从指定只读母盘建立私有写入层，或恢复自己保存的工作盘。工作盘在 Linux Docker 使用 `/workspace`，在 Hyper-V Windows 使用 `P:\Workspace`，在 Tart macOS 使用 `/Volumes/HitchletProject`。用户主目录由环境独立提供。

归还就绪环境时可选择保存或销毁工作盘。保存保留原工作盘上的租客写入和删除记录。计算资源查实归还后，目录才会显示可恢复的工作盘。新盘默认随租约回收，曾经保存的盘默认继续保留。归还时明确选择销毁会清理该盘的差分。

一次只能有一张 Ticket 领取同一保存盘。下一张票沿用已保存的原 Runtime、母盘版本和物理存储修订。Engine 修改存储配置后，新建工作盘使用新配置。保留盘及所引用的母盘和物理存储须继续可用。

## Linux Docker 预热制品

母盘用现有 OCI Registry 的可移植 Linux ext4 制品格式发布。盘内文件应带有目标环境的用户访问权限。Runtime 在已配置 Registry 的情况下，可按仓库和 manifest 摘要把制品预热到管理员提供的独立私有缓存目录。

    HITCHLET_RUNTIME_AGENT_CONFIG=/path/runtime.json \
      node dist/main.js stage-project-mother repository sha256:<manifest-digest> /path/project-cache

入口沿用 Registry 凭据和 digest 校验，返回磁盘内容摘要、名称及可登记的只读 storageRoots 项。先用部署的 Runtime 注册该根，使 Runtime 与 Docker daemon 看到同一只读挂载，再通过 Controller 的 HITCHLET_WORKSPACE_TEMPLATES_FILE 声明哪些租客能选用同一版本及哪些 Engine 已经预热。下面字段值应换成预热回执和对应的实际身份。

    [
      {
        "versionId": "sha256:<disk-digest>",
        "name": "Project starter",
        "consumerIds": ["<consumer-uuid>"],
        "nodes": {
          "<node-uuid>": "/path/project-cache/<manifest-hex>/readonly"
        }
      }
    ]

缓存未声明的 Engine 不参与该版本的申请，调度继续使用现有镜像缓存和可用性顺序。运行中的租约无需拉母盘或复制完整文件。写入层由冻结的 Engine 存储承担。实际存储必须支持 OverlayFS 的 upperdir 与 workdir，保留层两者位于同一文件系统。部署时为只读母盘选用真实挂载源。

## Hyper-V Windows 母盘

通过 Hyper-V Runtime 的 `--prewarm-tool-disk origin repository manifest-digest [credential-file]` 预热封存 VHDX，使用回执的磁盘内容摘要作为 `versionId`。母盘需要 GPT 数据分区与 NTFS `Workspace` 目录，由准备制品的管理员赋予租客账户写入所需权限。Controller 的 `nodes` 为对应 Engine 登记如下内容，其中 `volumeId` 是 GPT 分区 GUID。

    { "kind": "hyperv-vhdx", "volumeId": "<partition-guid>" }

Runtime 使用原生差分 VHDX，放在该票绑定的存储修订。申请工作盘的 Windows VM 使用独立数据盘插槽。来宾按分区身份挂载，交付时普通 SSH 账户必须能写入并删除工作目录内的探测文件。

## Tart macOS 母盘

在 Tart Runtime 可访问的私有缓存准备只读原始 APFS 磁盘镜像，将数据卷命名为 `HitchletProject`，设置可供来宾租客账户写入的权限。管理员在现有 Controller 清单登记原始文件 SHA-256 和 APFS 卷 UUID。

    { "kind": "tart-raw", "file": "/path/cache/project.img", "volumeId": "<volume-uuid>" }

母盘与该票绑定的工作盘存储必须位于支持 `clonefile` 的同一 APFS 卷。Runtime 验证并克隆母盘，Tart 挂载独立项目盘，来宾按卷 UUID 找到挂载路径并以普通账户验证写入。图像制备和登记目前由管理员完成。
