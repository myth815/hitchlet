export const engineDeploymentIssues = {
  unsupported_platform: "当前设备不支持这个引擎。",
  deployment_failed: "引擎部署失败。",
  engine_owned_elsewhere: "该引擎已登记到另一台设备。",
  registration_failed: "引擎已启动，登记失败。",
  device_installer_update_required: "更新设备服务后即可使用此安装方案。",
  containerd_autodiscovery:
    "已有 Docker 实例未指定 containerd。安装系统 Docker 后，该实例重启会自动连接系统 containerd，原有容器可能无法恢复。请给已有实例明确指定独立的 containerd 后重试。",
  containerd_namespace_conflict:
    "已有 Docker 实例占用了系统 containerd 的同一命名空间。两个引擎会操作同一组容器或插件。",
  containerd_socket_conflict:
    "已有服务占用了系统 containerd 的 socket（/run/containerd/containerd.sock），启动系统服务会与它冲突。",
  containerd_package_change:
    "安装会变更已有 Docker 实例正在使用的系统 containerd 软件包，可能中断其容器。",
  docker_desktop_artifact_unavailable:
    "当前平台的 Docker Desktop 安装制品不可用。",
  docker_desktop_package_conflict:
    "这台设备上已有另一套 Docker Desktop 安装，已保留现有安装。",
  docker_desktop_virtualization_unavailable:
    "当前设备的系统未提供 Docker Desktop 所需的虚拟化能力。",
  docker_desktop_needs_start:
    "请在设备上打开 Docker Desktop，完成首次启动后会自动接管。",
  docker_package_conflict:
    "安装会覆盖已有的 Docker 系统文件，或要求移除其他软件包。",
};
