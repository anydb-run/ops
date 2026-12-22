# NixOS 全盘安装与重装指南

本指南说明如何使用 [nix/setup/reset.js](../nix/setup/reset.js)、[nix/setup/run.js](../nix/setup/run.js) 与 [nix/setup/verify.js](../nix/setup/verify.js) 将新机器或现有云主机全盘重装为三层 NixOS 系统。日常软件新增与升级见 [NixOS 软件添加与版本升级指南](./nix.soft.md)，新增或修改脚本前先参考 [JS 代码规范与审查指南](./js.md) 与 [新建技能文档指南](./skill.new.md)。

日常升级无需刷盘。先阅读[内核配置和逐台验收](../nix/README.md)，在构建机用 `./nix/build.js --sys <host>` 预构建。新节点默认保留通用内核，核实控制器与上联驱动后才设置 `GUEST_KERNEL`。重装前备份持久目录并校验异机副本，实例名和公网地址必须同时匹配。

## 前置条件

- 已克隆 `ops` 主仓与私有 `conf/` 配置仓，并已在仓库根目录执行 `bun i`。
- 执行镜像构建与刷盘的构建机需为 `x86_64-linux`，具备 `nix`、`bun`、`rsync`、`root` 权限，且可通过 `conf/ssh/id_ed25519` 登录目标机。
- 重装 Contabo 实例需已配置 `conf/cloud/contabo/jssite.js`。
- 本机若无法直连目标公网 22 端口，统一通过 `--jump <host>` 或环境变量 `OPS_SSH_JUMP=<host>` 经可达跳转机（如 `s1`、`sea`）转发。
- 若使用一次性临时目录执行安装，统一克隆到构建机 `/tmp/ops` 与 `/tmp/ops/conf`，完成后清理。

## 工具用法

- 先重置目标机为干净 Debian（适用于当前根盘为在线 Btrfs 的机器）：
  - `./nix/setup/reset.js c-us-01 --yes`
  - `./nix/setup/reset.js c-us-01 --yes --jump s1`
- 执行全流程安装（构建极简底座镜像、刷盘等待重启、验收第 1 层后自动调用 [nix/deploy.js](../nix/deploy.js) 部署第 2 层与第 3 层并做全量验收）：
  - `./nix/setup/run.js c-us-01 --yes`
  - `./nix/setup/run.js c-us-01 --yes --reset`
  - `./nix/setup/run.js c-us-01 --yes --boot-only`
- 常用选项（详见各脚本 `--help`）：
  - `--yes`：确认破坏性重装或覆盖写盘，缺省时脚本直接拒绝执行。
  - `--reset`：刷盘前先通过 Contabo 接口重装为 Debian 并等待就绪。
  - `--boot-only`：仅刷写或验收第 1 层底座，不部署第 2 层系统与第 3 层配置。
  - `--target-ip <ip>`：覆盖刷盘前连接目标机使用的初始地址。
  - `--wait <sec>`：覆盖等待目标机重启上线或系统就绪的超时秒数。
  - `--jump <host>` 或 `-J <host>`：指定 SSH 跳转机（默认读取 `OPS_SSH_JUMP`）。
- 远程验收已装机器：
  - `./nix/setup/verify.js`
  - `./nix/setup/verify.js c-us-01 c-us-02 --jump s1`
  - `./nix/setup/verify.js c-us-01 --boot-only --jump s1`
- 独立构建镜像或仅做后续部署：
  - `./nix/build.js c-us-01`
  - `./nix/build.js --sys c-us-01`
  - `./nix/deploy.js c-us-01`

## 决策点与停机条件

- 目标机当前根分区若为在线 Btrfs，严禁直接执行覆盖写盘（脚本会主动拦截）；Contabo 实例须先执行 `reset.js` 或在 `run.js` 附加 `--reset`，其他云厂商须先通过控制台切入救援环境或 ext4 初始系统。
- 严禁对当前执行脚本的构建机自身执行 `reset.js` 或 `run.js`（脚本会按主机名拦截）；重装当前跳板或构建机前，须先切换到另一台已完成验收的节点执行。
- 批量重装时先处理单台验证机，若重启后未在 `--wait` 内上线、第 1 层验收失败或第 2 层部署报错，立即停机排查，不得继续操作其余主机。
- 切换新节点充当构建机前，须确认其可免密连通目标机与代码仓；若目标私有配置仓无拉取权限，须先通过安全通道同步 `conf/`。
- 若重装后某台机器公网 IPv6 网关邻居解析异常，先用 Contabo 实际实例配置核对地址与网关，排除上游交换机问题后再决定是否调整网络配置。

## 核验清单

- 脚本改动后运行 `bun test test/nixHost.test.js test/nixSetup.test.js`、`bunx oxlint nix/ test/nixSetup.test.js`、`bun fmt --no-script --check nix/ test/nixSetup.test.js` 与 `bunx knip`。
- 装机完成后执行 `./nix/setup/verify.js <host...>`，确认全部主机均满足以下结果：
  - 主机名与内核符合预期，根分区已自动扩满整盘。
  - `/boot` 为 `ext4`，`/boot/efi` 为 `vfat`，`/mnt/db` 与 `/tmp` 均为硬盘 Btrfs 且具备 `C` 标记。
  - `/root/.ssh/id_ed25519` 权限为 `600`，`git_clone` 可拉取主仓，`git_user` 已写入。
  - `auto-grow-root`、`ntpd-rs`、`sys-tune` 均为 `active`，`zram` 已启用。
  - `bun`、`rustc` 与 `init_done` 已就绪，`v6_ping` 正常（异常时单独记录排查）。
