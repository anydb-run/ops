# 服务更新

按 `conf/vps/<主机名>.js` 中启用的服务选择目标主机。在仓库根目录先用 `--dry-run` 核对部署范围。

```sh
./soft/anydb/srv.sh --local-bin ./target/release/anydbd --dry-run
./soft/anydb/srv.sh --local-bin ./target/release/anydbd
```

- `--local-bin` 上传已编译的文件。改用 `--src` 可指定远端源码目录，在目标主机编译。
- 默认替换 `/opt/bin/` 下的程序并重新加载服务。需要重启时用 `--action restart`。
- 更新压缩服务用 `./soft/anydb/compact.sh`。其他服务的参数见 `./soft/deploy.js --help`。
