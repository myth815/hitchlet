export const engineDeploymentIssues = {
  unsupported_platform: "当前设备不支持这个引擎。",
  deployment_failed: "引擎部署失败。",
  engine_owned_elsewhere: "该引擎已登记到另一台设备。",
  registration_failed: "引擎已启动，登记失败。",
  device_installer_update_required:
    "设备服务需要更新到支持共存检查的版本，才能安装系统 Docker。",
  containerd_autodiscovery:
    "已有 Docker 实例未指定 containerd。安装系统 Docker 后，该实例重启会自动连接系统 containerd，原有容器可能无法恢复。请给已有实例明确指定独立的 containerd 后重试。",
  containerd_namespace_conflict:
    "已有 Docker 实例占用了系统 containerd 的同一命名空间。两个引擎会操作同一组容器或插件。",
  containerd_socket_conflict:
    "已有服务占用了系统 containerd 的 socket（/run/containerd/containerd.sock），启动系统服务会与它冲突。",
  containerd_package_change:
    "安装会变更已有 Docker 实例正在使用的系统 containerd 软件包，可能中断其容器。",
  docker_package_conflict:
    "安装会覆盖已有的 Docker 系统文件，或要求移除其他软件包。",
};
