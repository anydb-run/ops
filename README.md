# anydb/ops

AnyDB 的站点、网络和服务器运维工具。

安装 [Bun](https://bun.sh/)，确认有私有配置仓库的 SSH 访问权限。先将 [WebC](https://atomgit.com/anydb/webc) 克隆到 `../site/webc` 并在该目录运行 `bun i`，提供本地依赖 `@webc.site/s3`。回到本仓库根目录运行 `./init.js`，同步 `conf/` 并安装依赖。凭据和主机清单只放在 `conf/`。

## 工具

- [云厂商目录规划](./doc/cloud.md)
- [网站发布与对象回收](./doc/s3dist.md)
- [静态站点与分线路解析](./tool/site/README.md)
- [阿里云 ESA 加速](./tool/esa/README.md)
- [DNS 迁移](./tool/dns/README.md)
- [Cloudflare Worker 与证书续期](./cf/README.md)
- [EasyTier 组网](./tool/easytier/README.md)
- [NixOS 部署与维护](./nix/README.md)
- [服务更新](./soft/README.md)

开发前阅读 [JS 规范](./skill/js.md)。提交前运行 `bun test`、`bun run lint` 和 `bun run knip`。
