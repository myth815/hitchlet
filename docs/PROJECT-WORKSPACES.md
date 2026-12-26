# 工程工作盘

申请 Linux Docker 环境时，租客可以使用默认工作目录，从指定只读母盘建立差分，或恢复自己保存的工作盘。工作盘挂载到应用已有的 /workspace，用户主目录仍由环境独立提供。系统镜像、工具盘和现有外部存储授权继续各自履约。

归还就绪环境时可选择保存或销毁工作盘。保存只保留 OverlayFS 的私有写入层，包括删除记录。计算资源查实归还后，目录才会显示可恢复的工作盘。新盘默认随租约回收，曾经保存的盘默认继续保留。归还时明确选择销毁会清理该盘的差分。

一次只能有一张 Ticket 领取同一保存盘。下一张票沿用已保存的原 Runtime、母盘版本和物理存储修订。Engine 修改存储配置后，新建工作盘使用新配置。保留盘及所引用的母盘和物理存储须继续可用。

## 预热制品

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

目前产品路径覆盖 Linux Docker。Hyper-V 和 Tart 的原生差分能力已有独立验证，当前工作盘契约尚未挂到这些 Provider。已保存盘按原存储绑定恢复。
