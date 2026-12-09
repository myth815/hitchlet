# Linux Docker 租约性能监控

租客在「我的 Ticket」打开已交付的 Linux Docker 环境，在「性能」中开启或关闭采样。默认间隔为 5 秒，可设为 1–60 秒。历史默认保留 7 天，可设为 1–30 天。有完整管理权限的管理员可以在环境详情查看同一份历史。归还后，租客可在原 Ticket 中查看尚在保留期内的曲线。

- CPU 曲线使用 cgroup 的累计 CPU 时间和相邻样本间隔计算，标出本次分配的 CPU 上限。内存曲线显示 cgroup 当前使用量和上限。
- 磁盘和网络曲线显示计数器差值除以采样间隔。网络读取容器网络命名空间中的接口计数器，过滤 loopback。采集器更换、计数器回退和采样中断在图中保留间隔。
- 近一小时内的曲线使用原始样本。更长的时间窗按时间分桶显示各桶的首尾样本，保留 Docker OOM 事件的原始时间。
- GPU 卡的宿主机统计与租约性能分开呈现。当前 Go 采集器提供 CPU、内存、磁盘和网络。独立设备权限及租约归属尚不可证明的 GPU 不写入租约曲线。

## 节点配置

用现有 [Hitchlet CLI 工具流程](TOOLS-CLI.md)配置 Runtime Agent。Linux Docker 节点需要在运行配置中开启 `toolSession`，必需工具可以为空。Agent 在 `toolPacks.session` 中声明支持 `hitchlet profile` 的 CLI 和同架构的 `profile` 发行项。CLI 批准磁盘摘要及其盘内可执行文件摘要，`profile` 批准磁盘摘要及对应 OCI 清单摘要。租约交付时冻结可用版本。租客开关监控不要求更换镜像、容器或租约。

启用后，Runtime 复用现有工具挂载、验证和执行路径，以工作负载用户身份运行 `hitchlet profile`。Go 采集器通过当前分配的 Unix socket 上报；Center 通过节点既有双向 TLS 通道读回。采集频率可在运行时修改。Center 复用持久化的偏好、分配代次和样本游标来恢复，Runtime 进程重启可以为同一租约重新启动采集。关闭及归还沿既有停用和资源回收流程确认。

镜像缓存核验与分配完整性巡检共用 Foundation 的任务和 Worker 池运行可并发的 Provider 查询。镜像写操作、容量、Ticket、Lease、执行认领和回收回执继续由原有持久事务和 Provider 管理。
