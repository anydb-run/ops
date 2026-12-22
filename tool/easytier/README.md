# EasyTier 组网

在 `conf/net/easytier.js` 定义节点和网络，在 `conf/HOST.js` 维护主机地址。公网中继和核心节点接受连接，办公节点优先直连，叶子节点只发起出站连接。

中继和核心节点需开放配置端口的 TCP 和 UDP，以及端口号加 2 的 UDP 供 QUIC 使用。

在仓库根目录运行，节点名换成配置中的名称。

```sh
./tool/easytier/setup.js node-a node-b
./tool/easytier/setup.js local --name my-mac --stage-local
```

- `--stage-local` 只安装本机 Mac 配置，不重启服务。
- `--all` 更新所有非 NixOS 节点。NixOS 节点随[系统部署](../../nix/README.md)更新。

在节点上运行 `easytier-cli peer` 和 `easytier-cli route` 检查邻居与路由。升级前参阅[滚动更新说明](../../skill/nix.soft.md#easytier-滚动更新)。
