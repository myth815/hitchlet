# Linux VNC 工具包

每种桌面分别构建为按架构发布的 ext4 工具包。共同入口管理 TigerVNC、会话总线、键盘、字体和进程回收。基础版带 Openbox、Tint2、PCManFM 和 xterm。构建阶段在 Ubuntu 24.04 基础镜像内安装依赖。交付后的容器和设备直接运行盘内的程序。

```sh
docker build --platform linux/arm64 --build-arg DESKTOP=xfce \
  --output type=local,dest=./vnc-pack docker/tools/remote-vnc
```

可用配方包括 `basic`、`lxqt`、`xfce`、`mate`、`cinnamon`、`plasma` 和 `gnome`。Plasma 和 GNOME 的配方使用 Ubuntu 24.04 的 X11 版本。

- 将已验收的 Docker 选项写入 Linux Runtime 的 `toolPacks.desktops`，例如 `{"xfce":"sha256:<摘要>"}`。将镜像以 `<工具目录>/images/<SHA-256>.ext4` 保存为 root 所有的只读文件。现有 `toolPacks.packs["remote-vnc"]` 的首条摘要仍提供基础版。启用 `runtimeProfile.toolPacksEnabled` 的节点会在交付时预留目录，租客开通时只读挂载所选桌面。
- 在由 Go 服务管理桌面的 Ubuntu 设备上，将每套的 `disk.ext4` 和 `disk.sha256` 保存到 root 所有的 `/var/lib/hitchlet/tools/remote-vnc/<桌面 ID>/`。基础版沿用父目录。systemd 在桌面服务的挂载命名空间内挂入该盘，停止或切换时释放挂载。

两种配置使用相同的摘要。如果同一台机器同时提供这两种用途，分别复制镜像文件以便独立管理各自的 loop 挂载。

容器和整机运行同一个桌面入口。桌面停止时，入口的监督进程会回收它启动的进程，包括从终端启动的后台进程。容器的会话状态放在 Docker 的共享内存文件系统中，随容器停止清理。
