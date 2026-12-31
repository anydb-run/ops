# NixOS 软件添加与版本升级指南

本指南说明如何在三层架构下新增 NixOS 与跨平台软件、保持版本号一处定义，并通过 [nix/update.js](../nix/update.js)、[nix/deploy.js](../nix/deploy.js)、[nix/build.js](../nix/build.js) 与 [tool/easytier/setup.js](../tool/easytier/setup.js) 完成升级与部署。新增技能前先参考 [新建技能文档指南](./skill.new.md)。

## 前置条件

- 已克隆 `ops` 主仓与私有 `conf/` 配置仓（执行环境需有 `bun`、`nix` 与 SSH 访问权限）。
- 修改或新增 JS 脚本前已阅读 [JS 代码规范与审查指南](./js.md)。
- 了解当前三层边界：第 1 层 `nix/boot/` 仅保留极简开机底座，禁止塞入业务与开发软件；第 2 层 `nix/mod/` 与 `nix/soft/` 托管系统软件与服务；第 3 层 `nix/disk/` 与 `conf/disk/` 托管非 Nix 同步文件。

## 软件版本一处定义

- 纯 NixOS 软件包：不在任何配置文件里写版本号，直接跟随 [nix/flake.lock](../nix/flake.lock) 的 `nixos-unstable`，由 `./nix/update.js` 统一推进。
- 运行期自管理语言工具与插件：`bun` 放在 [nix/disk/etc/mise/config.toml](../nix/disk/etc/mise/config.toml) 声明 `latest`；`rust` 放在 `/opt/rust` 追 `nightly`；`fish` 插件与 `neovim` 插件各自拆分为 `nix/disk/opt/init/*.sh`，由 [nix/disk/opt/bin/tool-init](../nix/disk/opt/bin/tool-init) 扫描目录执行并按工具记录 `/var/lib/tool-init/<name>.done`（均不写死版本号）。
- 系统级与跨平台共享版本：统一定义在 [nix/ver.json](../nix/ver.json)（`stateVersion`、`kernel` 与 `soft.<pkg>`）；非 NixOS 节点安装脚本（如 [tool/easytier/setup.js](../tool/easytier/setup.js)）直接读取 `ver.json` 中的 `soft.<pkg>`，严禁在脚本里重复硬编码版本号。
- 运行期自管理工具：`agy` 由 [nix/disk/opt/init/agy.sh](../nix/disk/opt/init/agy.sh) 按官方发布清单安装到 `/root/.local/bin/agy` 并校验 sha512，版本随清单更新；fish 的 PATH 与 `--dangerously-skip-permissions` 别名由 [agy.fish](../nix/disk/root/.config/fish/conf.d/agy.fish) 下发。
- 自动回写机制：运行 `./nix/update.js` 时会先执行 `nix flake update`，再自动从更新后的 `nixpkgs` 计算并回写 `stateVersion` 与 `soft` 下每个包的最新版本号到 [nix/ver.json](../nix/ver.json)。
- 节点差异与密钥配置：节点拓扑与凭据统一放在私有 `conf/` 仓（如 `conf/HOST.js`、`conf/net/easytier.js`），通过 [nix/lib/sync.js](../nix/lib/sync.js) 渲染后以 `chmod 600` 下发到目标盘，严禁把私钥、密码或 `network_secret` 写入 `ops` 仓或 `/nix/store`。

## 新增软件步骤

- 判断软件归属：优先选 `nixpkgs`（写入 `nix/soft/<name>.nix` 并在 [nix/soft/default.nix](../nix/soft/default.nix) 导入）；需要频繁 `update` 的语言工具交给 `mise` 或 `rustup`；需要同时安装在 macOS 或非 NixOS Linux 的软件才登记到 [nix/ver.json](../nix/ver.json) 的 `soft` 字段。
- 声明第 2 层 Nix 模块：在 `nix/soft/<name>.nix` 中安装包、按需声明防火墙端口与 `systemd.services.<name>`；若服务读取含密钥的配置文件，用 `unitConfig.ConditionPathExists` 指向 `/etc/<name>/...`，不要通过 `types.path` 将密钥拷入 `/nix/store`。
- 补充第 3 层非 Nix 配置：公开配置模板放 `nix/disk/`，由 `nix/lib/sync.js` 通过 `rsync --checksum` 自动同步；动态或含密钥配置在 `conf/` 建配置模块、在 `lib/` 写纯渲染函数并接入 [nix/lib/sync.js](../nix/lib/sync.js)。
- 补充跨平台安装脚本（按需）：在 `tool/<name>/setup.js` 中读取 `../../nix/ver.json` 的 `soft.<name>` 下载对应版本二进制并注册系统服务（macOS 用 `LaunchDaemon`，非 NixOS Linux 用 `systemd`）。
- 避免污染第 1 层：除非是启动、分区、网络或 SSH 必需工具，不要将新包加入 `nix/boot/`。

## 工具用法

- 预检完整 NixOS closure（不切换系统）：
  - `./nix/build.js --sys c-us-02`
- 部署第 2 层系统与第 3 层配置（相同 store 路径自动跳过切换）：
  - `./nix/deploy.js c-us-02`
  - `./nix/deploy.js --sync-only c-us-02`
  - `./nix/deploy.js --upgrade-tools c-us-02`
- 一键升级 `flake.lock`、`ver.json`（含 `soft.*`）、预检构建、推送并全量部署升级运行期工具链：
  - `./nix/update.js`
  - `./nix/update.js --no-deploy --no-push`
- 部署或升级跨平台非 NixOS 节点（以 `easytier` 为例）：
  - `./tool/easytier/setup.js local`
  - `./tool/easytier/setup.js sea`
  - `./tool/easytier/setup.js local --stage-local` 只校验并安装本机 Mac 的配置与启动文件。要求已安装锁定版本，不下载、不重启。进程仍沿用原来的监听和日志级别。

## EasyTier 滚动更新

- 先核对 [拓扑生成器](../lib/net/easytier.js)。当前版本为 IPv4 通配 TCP、UDP 自动建立 IPv6 监听，重复声明会持续报端口占用。保留两个 QUIC 地址。叶节点沿用空监听、单线程和禁止中继。升级版本时对照[监听计划](https://github.com/EasyTier/EasyTier/blob/v2.7.1/easytier-core/src/listener/plan.rs)重新验证。
- 每次只处理一台。先通过独立于当前隧道的 SSH 会话登录，使用已信任的主机密钥，核实身份和远端 SSH 连接的两端地址。保持备用会话可用。只有隧道地址可用时暂缓切换，不能仅凭端口可达就重启。先检查正在使用的交互会话。
- 核对现有配置与预期差异，变更前用目标版本 `easytier-core --check-config -c <文件>` 校验，避免输出配置内容。Windows 安装器以 LocalSystem 服务为前提，仅 SYSTEM 与管理员可读取配置。Mac 启动参数设置控制台级别为 warn，[进程日志参数](https://github.com/EasyTier/EasyTier/blob/v2.7.1/easytier/src/common/config.rs)不能通过 TOML 设置。
- 更新后用 `easytier-cli peer` 观察路由收敛，监听节点通过系统套接字确认双栈各有 TCP、UDP 和 QUIC。分别新建独立 SSH 与隧道 SSH，会话恢复后再继续。若失败，使用独立通道恢复受限权限的原配置并重启该服务。普通安装命令会重新安装或重启服务，仅改配置时避免批量执行 `--all`。

## 决策点与停机条件

- 新增软件涉及对外开放防火墙端口、新增虚拟网卡命名或可能与现有网段冲突时，先确认端口与网段后再部署。
- 若发现配置含密钥且模块会将其写入 `/nix/store`，必须停止并改为通过 `nix/lib/sync.js` 下发到 `/etc/`（权限 `0600`）。
- 若 `./nix/update.js` 在预检构建阶段失败，立即停止排查，不得跳过构建直接提交或推送 `nix/flake.lock` 与 `nix/ver.json`。
- 若目标软件在 `ver.json` 中登记的键名与 `nixpkgs` 顶层属性名不一致，须先调整 `ver.json` 键名或在 `update.js` 中明确映射后再执行升级。

## 核验清单

- 运行 `bun test test/nixHost.test.js test/easytier.test.js`、`bunx oxlint` 与 `bun fmt --no-script --check` 确认脚本与配置断言通过。
- 检查 `nix/ver.json` 与 `tool/` 下安装脚本，确认无重复硬编码版本号。
- 在构建机验证 `./nix/build.js --sys <host>` 与 `./nix/deploy.js <host>`，确认新服务 `systemctl is-active <name>` 正常且无密钥落入 `/nix/store`。
- 若新增了 `tool/` 入口脚本或 `lib/` 被私有 `conf/` 引用的模块，同步更新相关入口配置与 [AGENTS.md](../AGENTS.md)。
