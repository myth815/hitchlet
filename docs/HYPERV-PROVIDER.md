# Hyper-V 来宾初始化与归还

普通 Linux 租约使用已封存的 amd64 Gen2 单盘模板。母盘须安装 cloud-init、OpenSSH 和 Hyper-V 来宾网络支持，封存前清除实例身份和旧 SSH 密钥。宿主需要 Hyper-V、OpenSSH 的 ssh-keygen 和 IMAPI2。预热复核当前节点绑定和本地模板证明，返回就绪，无需下载镜像。

## 身份与交付

- Provider 从同一 allocation 的凭据记录取租客公钥，连同账户和契约摘要冻结到创建请求。Runtime 校验模板并复制系统盘，创建独立 Gen2 VM，启用 Linux Secure Boot。
- Runtime 在该 VM 的专属目录生成主机密钥和 CIDATA 光盘。NoCloud 以原生 VM ID 派生实例 ID 和主机名，授权租客公钥。主机私钥仅用于来宾初始化，临时文件在制盘后清除。光盘随 VM 归还。
- Provider 读回同一 VM、初始化回执和主机公钥，在原交付期限内等待地址和 SSH。只有主机身份、租客认证、cloud-init、系统架构和工作目录验证通过，才能交付。
- Windows 使用[泛化模板首次启动和 PowerShell Direct](HYPERV-MANAGEMENT-AND-GUEST.md#windows-首次启动与租客身份)。平台自用 Ubuntu 按现有无租客 SSH 的路径处理。Linux 普通租约当前只支持单系统盘，不支持附加工具盘。

## 恢复与归还

同一创建请求复用原有 VM、介质和凭据。实际身份或初始化证据不一致时保留不确定状态，避免重新生成身份。归还依据原资源记录关闭并删除 VM、专属目录及介质，核实缺席后提交清理回执。租客可通过原票、租约 ID 和代次读取单 VM 归还证明。交付前的容器清理日志仍按容器资源校验。

[Runtime 入口](HYPERV-RUNTIME-ENTRY.md) · [模板登记与 SSH 验证](HYPERV-READINESS-AND-DRAFTS.md)
