# NixOS 部署与维护

在构建机的仓库根目录运行。将 `node-a` 换成 `conf/HOST.js` 中的主机名。部署时省略主机名会选中所有主机。

```sh
./nix/build.js node-a --sys
./nix/deploy.js node-a
```

运行 `./nix/deploy.js node-a --sync-only` 会同步 `nix/disk/` 和 `conf/disk/`，并检查工具初始化状态。此命令跳过 Nix 构建与系统切换。通过 [EasyTier](../tool/easytier/README.md) 连接时加 `--mesh`。

[全盘安装与重装](../skill/nix.setup.md) · [软件添加与升级](../skill/nix.soft.md) · [验收和回滚](#验收和回滚)

## 磁盘布局和扩容

磁盘选项由[公共常量](../lib/nix/DISK.js) 定义。在私有配置仓的 `conf/os/DISK.js` 中组合预设，每个预设是若干 `[选项, 值]` 组成的数组。顺序不限，同一选项只能出现一次。以下示例分别用于无裸卷、单裸卷和双裸卷。

```js
import {
  DISK_BOOT_MIB,
  DISK_ESP_MIB,
  DISK_MIN_ROOT,
  DISK_RAW_CNT,
  DISK_RAW_SIZE
} from 'lib/nix/DISK.js'

export const PLAIN = [[DISK_RAW_CNT, 0]],
  SINGLE = [[DISK_RAW_SIZE, '25G']],
  DUAL = [
    [DISK_RAW_SIZE, '25G'],
    [DISK_RAW_CNT, 2],
    [DISK_MIN_ROOT, '16G'],
    [DISK_ESP_MIB, 128],
    [DISK_BOOT_MIB, 512]
  ]
```

在 `conf/vps/<供应商>.js` 的主机条目中用 `disk` 引用预设数组。下例只展示名称和磁盘字段。保留各机已有的软件与角色配置。

```js
import { DUAL, PLAIN, SINGLE } from '../os/DISK.js'

export default [
  { name: 'node-a', disk: PLAIN },
  { name: 'node-b', disk: SINGLE },
  { name: 'node-c', disk: DUAL }
]
```

- 普通节点可显式设置 `[DISK_RAW_CNT, 0]`，不填 `DISK_RAW_SIZE`。省略 `disk` 也会使用默认布局。第四分区直接承载 Btrfs。配置裸卷后，第四分区是卷组 `vg0` 唯一的物理卷，`vg0/root` 承载 Btrfs。单卷名为 `anydb_raw`，多卷从 `anydb_raw0` 开始编号，最多 16 个。裸卷不挂载到 `/mnt/db`。
- [服务角色](./lib/sync.js) 由 `soft` 独立选择。启用 `anydb/srv` 的节点需要裸卷，仅启用 `anydb/compact` 的独立压缩节点可使用普通布局。选择裸卷预设不会启用服务。
- [容量规划](./lib/disk/plan.js) 按每卷容量计算，同一预设内各卷等大。容量后缀 `G` 表示 GiB，`M` 表示 MiB。示例双卷各 25 GiB，合计 50 GiB。`DISK_MIN_ROOT` 要求根空间至少 16 GiB，不限制可增长的上限。还需为引导分区、分区表和卷组元数据留足空间。若需固定根卷上限，可在裸卷预设中增加 `[DISK_ROOT_SIZE, '90G']`，先从同一常量模块导入该选项。上限须容纳最小根空间和镜像初始根卷。
- 镜像要求 512 字节逻辑扇区。默认 BIOS、EFI 和 `/boot` 分区依次为 1、256、1024 MiB。示例中的双卷预设使用 1、128、512 MiB。需要单独调整时，`DISK_BIOS_MIB`、`DISK_ESP_MIB`、`DISK_BOOT_MIB` 接受以 MiB 为单位的整数，下限依次为 1、128、512。EFI 系统分区使用 FAT32，挂载到 `/boot/efi`，第三分区使用 ext4。修改配置不会重排存量分区。
- [配置生成器](./lib/gen.js) 只接受 `disk` 数组。旧配置中的 `raw_lv_size`、`raw_lv_cnt`、`root_lv_size` 和 `compact_boot` 需移入预设并删除原字段。

### 启动与扩盘

- [启动扩容脚本](./boot/grow.sh) 校验挂载来源，扩展分区和物理卷，核对卷名、实际卷数及可用区段，确认能满足根卷下限后先将裸卷补到目标大小。未设置 `DISK_ROOT_SIZE` 时，根卷使用剩余全部物理区段。显式设置上限时，按 16 MiB 区段向上取整，剩余空间留在卷组中。最后扩展根文件系统。
- 脚本只扩不缩。已有裸卷大于新目标时保持原容量。禁止直接缩卷。若需更小的布局，先验证独立备份和恢复流程，再在新盘或经确认的重装盘上建卷。验收按配置精确比对，存量大卷不能按新盘目标签收。
- 在线扩盘后先确认来宾内核已识别新的磁盘容量。排空节点，在维护窗口执行 `systemctl restart auto-grow-root.service` 或重启系统。启动时即使分区已扩满，仍会检查物理卷并补做文件系统扩容。[服务端](./soft/anydb/srv.nix) 依赖扩容服务，扩容失败会阻止 `anydbd` 启动。先查 `journalctl -b -u auto-grow-root.service`，处理后复核服务与数据。

按[安装指南](../skill/nix.setup.md) 为本次安装设置独立的 `OPS_INSTALL_KNOWN_HOSTS` 临时文件。对 Contabo 实例先执行 `./nix/setup/reset.js --check node-a` 核实平台上的实例名、公网地址及 Debian 镜像，再执行 `./nix/setup/reset.js --plan node-a` 只读探测原系统的根盘，假定启动闭包为 1 GiB，按实际引导分区和卷数估算镜像大小。正式重置前会构建底座镜像和完整系统，按新镜像的实际未压缩大小重新验算。

首次启动和再启动后运行 `./nix/setup/verify.js node-a`。[磁盘验收](./setup/lib/rootVerify.js) 核对引导文件及更新余量、第四分区尾部、卷组与各卷大小、Btrfs 设备容量和扩容服务执行结果。任一项不符，停止后续节点操作。

## AnyDB 逐节点更新

在运维仓根目录执行。示例中的 `node-a` 和 `node-b` 代表同一架构的服务节点。压缩节点单独指定 `--unit anydb-compactd`，不要和服务节点混用制品。

```sh
./nix/anydb.js status node-a node-b --mesh
./nix/anydb.js push ./anydbd node-a --mesh
./nix/anydb.js rollback node-a --mesh
```

推送、回滚、调试和扩容须明确指定目标。连接前核对整批主机的角色与服务名，拒绝重复主机、指向同一管理端点的别名和混用服务。状态与日志查询保留省略主机的用法。推送前核对全部目标架构。上传到独立目录后，在目标机加锁并核对摘要。在线服务执行重启，原先停止的服务执行启动。脚本会核对主进程的可执行文件，可附加 `--health-url` 在目标机执行 HTTP 检查。确认租约、数据和服务健康后，再更新下一台。

检查失败会停止后续节点，恢复旧文件和原先的启停状态。首次安装失败会移除新文件。成功替换已有程序后，旧文件留在同目录的 `.prev`，手动回滚需要这个文件。自动恢复失败时先按错误输出检查暂存目录，勿删除恢复材料。

只更换磁盘文件时在推送命令加 `--no-reload`。运行中的服务继续执行旧程序，下次启动才会使用新文件。此模式只读核对原进程身份，不检查新进程或健康端点，不能视为上线验收。在线程序与磁盘文件不一致时拒绝叠加推送。若 `.prev` 正是在线程序，可用回滚命令取消这次替换，直接复位该文件并消耗这个回退点，不重启服务。

每个节点须返回本次操作的提交回执。回执缺失时先核对该节点的服务、进程和磁盘文件，再决定是否重试。连接中断可能发生在提交之后。

### 从单文件迁移到目录配置

服务端读取八份配置：`node.nt`、`obj.nt`、`pg.nt`、`s3.nt`、`worker.nt`、`cron.nt`、`compact.nt` 和 `valkey.nt`。`valkey.nt` 保存键值模块的启用开关与监听地址，默认只监听本机回环地址。同步时先在同一文件系统写入完整目录，核对摘要和权限，再原子更新 `/etc/anydb/srv` 链接。存量七份配置的目录会在下一次同步时生成八份配置的新版本目录，核对摘要和权限后原子切换链接。进程启动时只解析一次链接，用 `--conf-dir` 指向该版本。同步不会覆盖旧的 `srv.nt` 或独立压缩节点的 `node.nt`。现存内容、属主或权限异常时停止发布，先查明变更来源。已安装的启动器尚未包含新清单时，同步会跳过 `anydbd` 重启并提示，等待切换系统版本后由启动器加载新目录。

切换系统单元之前，核对节点编号、存储格式和磁盘归属，备份原配置、程序和系统版本。`worker.nt` 默认 `enabled: false`，与未开启 `worker_workerd` 的默认 `anydbd` 一致；仅在部署包含 `worker_workerd` 的服务端时显式开启 `worker_enabled: true`。在线节点先准备配置，并确认磁盘程序支持新参数。切换预检会以服务身份验证目录和程序入口。状态不明时停止。已停机或新装节点仍需检查启动条件，配置同步后单独激活并验证。切换系统有可能启动满足条件的服务。

恢复目录配置时用上一版输入重新生成并同步，核对链接指向后再受控重启。程序回滚只恢复可执行文件。旧程序若只接受单文件参数，还需恢复配套的系统单元和旧配置。数据格式有变更时先确认可读性。

## 性能与可靠性审查

[锁定依赖](./flake.lock) 中的 nixpkgs 为 `23bf3288d87f`。两种架构从 Linux 7.3.9 升至自编译 7.4，使用 systemd 262.2、ntpd-rs 1.9.0 和 kache 2.5.0。下文以内核 6.12 到 7.4 的共同接口为基础。内存、网卡队列、固件和磁盘类型需要现场确认。文中的容量是初始策略，未测得业务吞吐或尾延迟提升。

## P0 上线前必须处理

- 远程登录。[启动配置](./boot/ssh.nix) 关闭密码认证，但缺失公钥仍可生成系统。现在排除空行和注释后断言非空。未选择 fish 时沿用系统登录环境，避免精简配置求值失败。复用套接字改到用户的 `~/.ssh`，目录不存在时可能无法复用。仍保留 22、三次认证尝试、`MaxStartups 10:30:60` 和 60 秒三次保活。后者检测失活连接，前者限制未认证并发，均不能代替逐源限速。跳板共享出口，不直接加逐源封禁。见 [OpenSSH 配置](https://man.openbsd.org/ssh_config#ControlPath)。
- 剩余密钥风险。[制镜](./lib/build.js) 和[同步](./lib/sync.js) 仍向各节点写入同一把私钥。镜像、构建临时目录和备份必须按密钥管理。若该密钥也获集群 root 授权，单机失陷会波及其他节点。先按节点配置独立的只读拉取凭据、单独保留运维公钥，经第二条连接和仓库拉取验证后再撤销旧授权。本次没有轮换凭据或改动现有访问链路。
- 时钟回跳。原配置只限制运行阶段，守护进程重启又走启动阈值。[授时配置](./soft/statime.nix) 对两个阶段均禁止后退步进，默认偏差绝对值不超过 1 秒时以最多 200 ppm 渐调。实测 EFI 来宾启动时快 1.34 秒会触发防回拨退出，仅给这类主机设置 NTS_EXTENDED_SLEW，将渐调范围扩至 3 秒、速率上限 400 ppm。纠正 1.34 秒约需 56 分钟，频率与时间偏差敏感的工作负载应以实测偏差验收。前跳仍须小于 1000 秒，超过阈值会退出并可能反复重启。租约仍需单调时钟和应用层保护。单一 NTS 客户端保留 Nice −15 和 OOM 分数 −500，至少三个不同源达成共识，域名数量不代表独立运营方。进程启动和 `time-sync.target` 均不能证明已同步。大偏差先隔离写入，再离线校时。见 [ntpd-rs 阈值](https://docs.ntpd-rs.pendulum-project.org/latest/man/ntp.toml.5/)。
- 数据完整性。[挂载声明](./boot/disk.nix) 和[制镜](./lib/build.js) 原来给整个 `/var/lib` 设置 `+C`。新镜像只在空的 `/mnt/db`、`/tmp`、`/var/tmp` 设置继承，激活时检查挂载点。NoCOW 文件缺少数据校验和，快照共享块仍可能写时复制。[月度校验](https://btrfs.readthedocs.io/en/latest/Scrub.html) 不能验证这些文件的数据内容。AnyDB 工作目录在 `/var/lib/anydb`，请核对实际数据目录、WAL、校验和、备份恢复和同步写语义。存量 `+C` 及子目录不会自动撤销，禁止在线递归改属性或直接搬库。
- 节点白名单。旧脚本先清空再逐条加入，IPv6 列表变空时还会保留旧许可。[新脚本](./soft/anydb/peer.sh) 读取 systemd 环境文件，通过 `nft -f -` 单事务原子重建 `table inet anydb_peers` 内的 `peers_v4`、`peers_v6` 与 `ports` 命名集合（为匹配包打上 `0x616e6462` 防火墙标记放行），保证双栈集合整体切换并自动清空失效 IPv6 授权。确认运行时清单存在、属主正确且内容完整，否则空清单不放行节点专用端口。同步程序传递重启错误，同内容再次同步会重试失败的单元。

## P1 默认调整

### 自编译内核与适用范围

- [版本文件](./kernel/release.json) 固定 [2026 年 12 月 20 日正式发布的主线 7.4](https://www.kernel.org/) 和[源包摘要](https://cdn.kernel.org/pub/linux/kernel/v7.x/sha256sums.asc)。同期 stable 分支为 7.3.10。主线版本需主动追踪后续修复。更新时同步审核源码、哈希、种子版本及两架构最终配置。保留可启动的旧代。
- [构建](./kernel/default.nix) 使用对应架构锁定的 7.3 配置作为种子，以 olddefconfig 接纳新符号。只给已核验 virtio 磁盘和网卡的 KVM 节点设置 `guest_kernel: true`。未声明时使用原发行版内核。[模块白名单](./kernel/guest.awk) 缩短构建与部署，未加载模块的减少不能算作运行内存收益。禁用 Rust 内核组件，不影响用户态 Rust。新型号、直通、热插拔、非 virtio 控制器及依赖外部模块时先回退通用内核。`uplink` 可显式指定静态地址所在接口，多网卡要指定，单上联默认按以太网名称匹配。
- 两种架构均用 HZ=250。减少繁忙 CPU 的周期中断，基于 jiffies 的定时器粒度变为 4 毫秒，不手写 netdev_budget_usecs。禁用[分配剖析](https://docs.kernel.org/mm/allocation-profiling.html)省去追踪元数据，失去按分配点归因能力。保留 BTF、内存控制组和多代回收。BBR 与 fq 内建，CUBIC 可选，使用原版内核拥塞控制。低频短消息常受应用唤醒和 RTT 限制，需比较真实延迟。
- 构建输出按每个系统的 etc/hostname 匹配目标，错配在切换前终止。重装操作同时匹配实例名与公网 IPv4。官方镜像诊断时先记录原始配置，按[厂商说明](https://help.contabo.com/en/support/solutions/articles/103000270487-how-can-i-use-ipv6-on-my-server-)启用 IPv6 后重启，再比较网关邻居、外部双向连通和授时。NTS_PREFER_IPV4 仅改变时间服务的地址排序，可能减少可选源，无法修复 IPv6。禁止跨宿主机复制网关 MAC。
- 只有同一来宾的组播解析反复失败、单播确认有效时才设置 IPV6_NEIGHBOR_HINT，顺序为本机和网关各自的 MAC。还须显式指定 IPV6_RECOVERY 为 true 才能写入。[引导脚本](./boot/neighbor.sh) 要求唯一静态默认路由、接口 MAC、链路本地和全局地址都已就绪。有地址映射时直接返回。无邻居时触发普通发现，解析中最多监听 6 秒，只有观察到 FAILED 才在重新核验路由和邻居后发起一次动态 PROBE。读取和变更无法原子完成，仍有极短竞态。不会强制永久映射，内核仍会重新验证。若供应商迁移或换网关，旧提示可能短时误投或丢包，应清除提示并重新核实。用邻居状态和双向探测验收，服务退出码不能证明连通。见 [ip-neighbour](https://man7.org/linux/man-pages/man8/ip-neighbour.8.html)。

### 内核编译对照

[独立构建](./kernel/variant_li.nix)只生成测试包，不改启动配置。在对应架构的 Linux 上进入本目录，按需执行其中一行。每个版本都从同一基线派生，禁止混用内核与模块。

```sh
nix build .#guest-kernel --out-link baseline
nix build .#guest-kernel-tuned --out-link tuned
nix build .#guest-kernel-thinlto --out-link thinlto
nix build .#guest-kernel-cpu64 --out-link cpu64
```

- 基线为 Linux 7.4、GCC 16 和 `-O2`。调优版只用 [KCFLAGS](https://docs.kernel.org/kbuild/kbuild.html) 为第一代 Zen 和对应的 Neoverse 处理器指定 `-mtune`。指令调度和成本模型随目标变化，不提高指令集要求。迁移到不同宿主后可能退化。
- [Clang 21 与 ThinLTO](https://docs.kernel.org/kbuild/llvm.html) 允许跨编译单元内联，增加链接时间、内存需求，也可能改变代码大小。这一组同时更换编译器和链接方式，不能单独归因于 ThinLTO。
- `NR_CPUS=64` 只用于最大虚拟 CPU 编号小于 64 的来宾，限制扩容和热插拔。部分 [CPU 掩码](https://github.com/torvalds/linux/blob/v7.4/include/linux/cpumask.h) 能缩小，不保证降低每连接开销。保留默认上限，直到同型宿主的实测足以支持更改。
- 用配套模块隔离启动，核对最终配置和内核告警。固定 CPU、内存和磁盘，轮换各版本，比较空闲连接的内核内存、短消息往返延迟、吞吐、CPU 时间和 Btrfs 同步写。回环接口无法覆盖公网丢包和网卡队列，模拟器成绩不能推算线上收益。

### 启动、处理器与设备

- [系统模块](./mod/sys.nix) 撤销关闭安全缓解、审计和看门狗的启动参数，恢复内核时钟源选择和 NUMA、调度统计、自动分组策略。ARM 没有 x86 TSC，KVM 也不保证稳定 TSC。代价是部分系统调用、性能计数器及 NUMA 迁移开销。实际审计状态还取决于 NixOS 和审计服务。保留虚机来宾模块与裸机可再分发固件策略，直通和热插拔设备需另核驱动、固件及模块黑名单。见[内核参数](https://docs.kernel.org/admin-guide/kernel-parameters.html)。
- [启动层](./boot/default.nix) 沿用 x86 的 ttyS0 与 ARM 的 ttyAMA0，去掉强制启动的 ttyS0 实例，由 [systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd-getty-generator.html) 按实际控制台生成登录服务。ARM 板卡串口并不统一。镜像 x86 支持 BIOS 和 UEFI，ARM 仅 UEFI。GRUB 使用 `nodev`，菜单最多保留两代，BIOS 引导只由制镜流程写入回环设备。分区和根卷策略见[磁盘布局和扩容](#磁盘布局和扩容)。

### 内存、回写与资源限制

- [压缩交换](./soft/zram.nix) 在仅使用 zram 的节点启用 zstd，逻辑容量取内存和 8 GiB 的较小值，单页换入，swappiness 取 100。2/4 GiB 仍有等量逻辑交换，16/32 GiB 受上限约束。逻辑容量不等于物理占用，低压缩率仍可能触发 OOM。新增磁盘交换或 CPU 繁忙时重新比较 lzo-rle 和较低换页倾向。缩容前先确认可用内存，避免带压在线停用交换。见 [zram](https://docs.kernel.org/admin-guide/blockdev/zram.html)。
- [运行时调优](./mod/tune.sh) 仅保留脏页阈值，前台约为内存的 1/16，限制在 64–256 MiB，后台取其 1/4。2 GiB 对应 128/32 MiB，4 GiB 以上封顶。较低上限可能提前阻塞慢盘写入。取消全局无条件超配和对空闲页、水位、回收、规整、脏页寿命及回写周期的强制覆盖。分配可能更早返回失败。保留内核 OOM 选择，未并启 oomd，主服务 −300、压实进程 +200。见[虚拟内存参数](https://docs.kernel.org/admin-guide/sysctl/vm.html)。
- [服务限制](./mod/sys.nix) 把默认文件描述符软限额降到 1024，兼容 select，硬限额与 nr_open 保持 4194304。全机 file-max 只抬低值。AnyDB 连接服务 2097152、压实服务 1048576、EasyTier 65536。PAM 普通用户只指定文件硬限额，不再全员无限锁页。依赖锁页或大量描述符的其他程序须单独声明。NPROC 按用户、TasksMax 按控制组，各保留 65536，另查父级控制组。取消动态下调映射数量、inotify、epoll 及 AIO，当前 NixOS 映射上限 1048576，inotify 实例和监视数各 524288。见 [systemd 资源限制](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) 与[内核文件限制](https://docs.kernel.org/admin-guide/sysctl/fs.html)。

### 网络与边界

- [协议栈](./mod/net-tune.nix) 保留 BBR、fq、SYN cookies、遇黑洞才探测 TCP MTU 和按套接字启用的保活。ECN 从 3 改为 2，只响应对端协商，避免主动请求。3 在 [6.12](https://docs.kernel.org/6.12/networking/ip-sysctl.html) 未定义，在[较新内核](https://docs.kernel.org/networking/ip-sysctl.html) 主动请求 AccECN。代价是少用主动拥塞反馈。恢复内核的重传预算、空闲重启、自动合并、未发送低水位、pacing、请求迁移、临时端口、TIME_WAIT 和孤儿套接字策略。断线回收可能变慢，低延迟业务按套接字调整。临时端口池变小，大量同目的出站连接先检查耗尽情况。
- 原来把页固定为 4 KiB，分别把 TCP 和 UDP 的高水位写成半机内存对应的页数。现在让内核按实际页大小计算。撤销 16 KiB 默认缓冲和 UDP 最小值覆盖。按每 GiB 内存 4 MiB、限制 8–64 MiB 计算缓冲上限的目标下界，仅提高较小的上限，保留 TCP 最小和初始值。tcp_shrink_window 设为 1，允许协商了非零窗口缩放的 TCP 在接收端积压时缩窗到自动调优的内存限额。慢读流可能降速，检查重传与零窗口。空闲套接字不会预分配整个窗口。4 GiB 约 16 MiB，16 GiB 起约 64 MiB。1 Gbit/s、100 ms 的带宽延迟积约 11.9 MiB，实际还需协议开销。UDP 应用须申请缓冲，BBR 不控制 QUIC。并发满速流仍会放大内存占用。
- 监听队列和半连接队列按每 MiB 内存 8 项、限制 8192–131072，只增不减，应用 listen 参数仍可限制队列。连接跟踪按每 MiB 64 项、限制 32768–2097152，再取桶数四倍以内，取消在线重排哈希及缩短 TCP 超时。通常只抬低值。[7.4 源码](https://github.com/torvalds/linux/blob/v7.4/net/netfilter/nf_conntrack_core.c) 中显式指定哈希桶数会让默认上限变成其八倍。仅当实际桶数和声明相同、上限正好八倍且在用数不足目标的四分之一时，才把上限降至目标。变更的是新流准入上限，突发流量过大可能丢包，需监测丢弃计数。模块加载时用 CONNTRACK_BUCKETS 预设桶数，零表示自动。单个连接通常在两个方向各占一个哈希节点，四倍连接数满载时平均链长约八。桶数组常驻，连接按需分配。长空闲连接占表更久。UDP 普通与双向流默认通常为 30/120 秒，保活要短于路径上最短 NAT 超时。见[连接跟踪](https://docs.kernel.org/networking/nf_conntrack-sysctl.html)。
- [上联网卡](./boot/net.nix) 按静态 IPv6 地址与网关是否齐全决定 RA，由 networkd 处理，静态 IPv6 配动态 IPv4 时只启 DHCPv4。对 fe80: 开头的静态下一跳显式设置 GatewayOnLink 和 ::/0，避免路由安装依赖网关可达性检查。仍要用邻居发现解析链路层地址，网关填写错误会导致黑洞。服务器关闭临时地址，减少源地址漂移，牺牲地址隐私。保留现有转发状态、NixOS 宽松反向路径检查和可信 et0，不新增全局严格过滤。et0 可达全部本机端口，需核对成员权限。IPv6 源路由设为 −1 会拒绝类型 2，依赖移动 IPv6 时需例外。保留禁用非特权 BPF，取消强制关闭 JIT 加固，限制非特权内核日志，指针保护沿用 NixOS 的 1。见 [networkd](https://www.freedesktop.org/software/systemd/man/latest/systemd.network.html)。

### 存储、日志与构建

- Btrfs 同一文件系统的压缩等选项受首次挂载影响。保留 noatime、zstd:1、异步丢弃及空间缓存 v2，撤掉强制 SSD 和 60 秒提交间隔，回到介质检测与默认提交周期，可能增加周期性写入。数据库目录加 nodev、nosuid，仅日志目录追加 noexec，保留编译目录可执行。[每周整理](./mod/storage.nix) 从按 df 越满搬得越多改为仅回收空块组，每类最多 20 个。非空碎片仍需检查未分配空间后人工决策。见[挂载语义](https://btrfs.readthedocs.io/en/latest/btrfs-man5.html)和[整理空间要求](https://btrfs.readthedocs.io/en/latest/btrfs-balance.html)。
- [日志服务](./mod/logging.nix) 将系统日志和登录记录按 185 天管理，详见下文。转储沿用系统默认的两周清理规则，消除同路径重复声明。转储总量 512 MiB、预留 2 GiB，单次处理及外部存储限制 256 MiB，大进程可能缺少堆栈或完整转储。容量指标不能保证磁盘永不写满。撤销全局 30 秒停止期限，关机可能变慢，数据库仍用自己的 60 秒。见[转储配置](https://www.freedesktop.org/software/systemd/man/latest/coredump.conf.html)。
- [部署脚本](./lib/deploy.js) 在构建用户的 ~/.cache/ops/systems 中按目标只保留最新系统的引用，防止部署后清理未引用的包时丢失其他架构的自编译内核。根用户的闲置引用由临时文件服务在 30 天后回收，会占用一份各架构间不能共享的包。每日回收和安装后整理均先[核对引导](./mod/gc-boot.sh)，保留最近两代系统，再回收无引用的存储。每周去重，关闭写入时自动去重。按 /nix 容量 5% 设回收触发点，最高 10 GiB，目标三倍。运行时文件原子替换。总并行预算按每 GiB 一核、受 CPU 数限制，任务数每 2 GiB 一个，至少一个，每任务均分预算。构建器可能忽略 [cores 提示](https://nix.dev/manual/nix/stable/command-ref/conf-file.html)，并行构建可能变慢。
- 临时目录按 3 天清理，取消重启全清。[Rust 缓存](./soft/rust.nix) 从通用清理中排除。kache 2.5.0 的旧格式清理与按年龄清理互斥，拆成两次调用。保留 48 GiB 缓存限制、3 天闲置目标和 7 天缓存策略。移除按磁盘水位删除构建文件、Cargo 源码和 Git 数据库的逻辑，交给 [Cargo](https://doc.rust-lang.org/cargo/reference/config.html#cacheauto-clean-frequency) 管理。rustup 临时下载保留 3 天，mise 下载、Go 构建缓存、uv 缓存与 npm 日志保留 7 天。Bun、npm 包存储、Go 模块及已装工具链不直接按文件删除，换取离线可用性，需监测占用。

### 存储维护时段与限速

[维护计划](./mod/storage.nix) 按节点本地时间错开启动。原先周一零点的定时清理、去重、块组整理和批量丢弃可能同时占用磁盘。首次安装、关机后补跑、任务执行过久仍可能重叠。

| 时间 | 任务 | 取舍 |
|---|---|---|
| 每日零点后 | [清理旧代](./mod/gc.nix)和编译缓存 | 保留原有随机延迟 |
| 周一 03:30 起 | fstrim | Btrfs 使用[异步丢弃](https://btrfs.readthedocs.io/en/latest/Trim.html)，保留系统对其他支持丢弃的文件系统的维护，不提高设备丢弃速率 |
| 周三 03:30 起 | Nix 去重 | 推迟批量硬链接操作，短期内可能多占空间 |
| 周五 03:30 起 | 回收空块组 | 随机延迟最多 30 分钟，避免主动搬迁已占用的块组 |
| 每月首个周日 03:30 起 | Btrfs 在线校验 | 收窄原有 1 天的计时器合并窗口到 1 分钟，另加最多 30 分钟的随机延迟 |

[在线校验](https://btrfs.readthedocs.io/en/latest/btrfs-scrub.html) 以文件系统为单位，根卷与数据库等子卷只查一次。Linux 5.14 起支持每设备限速。none 和 mq-deadline 下仅设置空闲优先级不能保证带宽，本组单盘虚机通过 btrfs-progs 临时设置每盘 32 MiB/s，完成后恢复原值。按 250 GiB 实际读取量估算耗时约 2 小时 13 分钟，低吞吐设备可能更久。多设备总带宽随盘数增加，慢盘或业务延迟升高时应下调。NOCOW 文件通常没有数据校验和，单副本数据报错也不保证能修复。

### 进一步调优的依据

- [文件系统读写放大研究](https://arxiv.org/abs/1707.08514) 按操作区分数据与元数据开销。不能把旧版本测试倍数套到新内核。联合观察提交耗时、可分配空间、设备错误和 I/O 压力，避免只看 df 或为追求吞吐放宽刷盘保证。
- [Linux 监听计数](https://www.kernel.org/doc/html/next/networking/snmp_counter.html)中的 ListenDrops 可能来自多种丢弃路径。按端口比较 ss 中的监听队列和套接字丢包增量，同时检查 ListenOverflows、ReqQFull 与内存压力。计数口径不同，不能据此直接增大队列或缩短 SYN 重试。
- [接收缓存实测](https://blog.cloudflare.com/unbounded-memory-usage-by-tcp-for-receive-buffers-and-how-we-fixed-it/)说明慢读端可能占用过多内存，保留已有的窗口收缩。空闲连接不预分配整个缓冲上限。[拥塞控制共存实验](https://networking.ifip.org/2025/images/Net25_papers/1571127277.pdf)显示不同版本与竞争流的表现有差异，保留内建 BBR 与 fq，避免用短时吞吐推断跨境链路长期收益。
- 内核已支持[压缩交换的多算法重压缩](https://docs.kernel.org/admin-guide/blockdev/zram.html)。交换区基本空闲时，额外扫描没有可观的回收空间。先看 mm_stat 和内存压力，持续出现冷页和压缩率问题再比较二次压缩的 CPU 成本。

### 日志目录与轮转

| 路径 | 写入与清理 |
|---|---|
| `/var/log/journal/<机器标识>/` | journald 持久化，启用内置压缩，单文件 64 MiB 或一天轮转，最多 512 个文件。185 天、2 GiB、预留 12 GiB 共同限制在线查询范围，运行时上限 100 MiB。 |
| `/var/log/archive/journal/YYYY/MM/DD/HH.jsonl.zst` | [归档脚本](./mod/journal-archive.sh) 每小时第 5 分钟后随机延迟最多两分钟运行，开机补跑。按 UTC 导出已经结束的小时，包括完整字段，每行一个事件。单线程 zstd 级别 3，目录仅 root 可访问，文件权限 0600。 |
| `/var/log/wtmp-日期.zst`、`/var/log/btmp-日期.zst` | logrotate 按主机日期每日轮转非空登录记录，压缩后最多 185 份，轮转时检查 185 天期限。保留原有属主及权限。无新记录时旧文件可能延后删除。 |
| `/var/lib/systemd/coredump/` | 独立限额，转储可能含敏感数据，不导入日志归档。 |

[归档](https://www.freedesktop.org/software/systemd/man/latest/journalctl.html) 从最近的完整小时向前补齐，按小时结束时间设置文件修改时间，过满 185 天才清理。校验通过后原子改名，重跑跳过已完成的小时。授时未同步时暂停。单小时压缩超 1 GiB 或写入错误会让服务报错，继续尝试其他时段。可用空间小于 13 GiB 时停止写入，预留 12 GiB 和一份临时文件。监控服务失败、时间同步、最新归档时间与磁盘水位，修复后可重新启动服务。已有归档与在线日志共用磁盘，无法抵御整盘损坏。若[在线日志](https://www.freedesktop.org/software/systemd/man/latest/journald.conf.html)在导出前已轮转清理、受限流或事后才写入旧时间段，历史记录可能不完整。

EasyTier 2.7.1 给通配地址自动增加 IPv6 TCP 和 UDP 监听，重复配置会反复报地址占用。只在固定版本的 NixOS 节点省略两条重复声明，保留双栈 QUIC、对端和防火墙。参阅[监听计划](https://github.com/EasyTier/EasyTier/blob/v2.7.1/easytier-core/src/listener/plan.rs)。升级后检查实际监听，自动增加的监听即使失败也可能不影响进程存活。

在 ops 根目录运行 `bash test/nixArchive.sh` 可离线验证边界，需要 Linux、GNU 工具和 zstd。节点上执行以下只读检查。日志内容含来源地址等敏感字段，查询时按需筛选。

```bash
systemctl list-timers journal-archive.timer logrotate.timer nix-gc.timer
systemctl show journal-archive.service -p Result -p ExecMainStatus
journalctl -q -u journal-archive -u logrotate -n 12
journalctl --header | grep -m 1 'COMPRESSED-ZSTD'
du -sh /var/log/journal /var/log/archive/journal
find /var/log/archive/journal -type f -name '*.jsonl.zst' | sort | tail -3
ss -lnut | grep -E ':11010 |:11012 '
```

## P2 有证据再开启

- [多代回收](https://docs.kernel.org/admin-guide/mm/multigen_lru.html) 沿用运行内核策略，内存压力持续时比较缺页、回收和 CPU 消耗。[大页](https://docs.kernel.org/admin-guide/mm/transhuge.html) 仅设全局 madvise，不批量开启 16–2048 KiB。逐尺寸查看实际支持和继承，数据库按缺页延迟决定，避免抢占式规整。
- 原掩码在 32 核以上截断，且默认路由可能指向隧道。取消强制 IRQ 相关的软件分流、网卡卸载、按核数放大积压队列与 NAPI 时限。CONFIG_HZ 取决于内核构建，不能由架构推断。单队列软中断饱和才按在线 CPU 和 NUMA 测 RPS/RFS，多队列先看 RSS 与中断分布，单发送队列无需 XPS。转发流量先比较 GRO/GSO 与 UDP GRO，再决定是否启用，留意隧道分段和丢包。见[内核网络扩展指南](https://docs.kernel.org/networking/scaling.html)。
- 撤销按磁盘名强写调度器、预读、请求深度、完成亲和性、写回节流和调度器内部参数。云盘旋转标记不能代表后端。仅在设备列出候选时比较 NVMe/virtio 的 none、SATA SSD 的 mq-deadline 和机械盘的 bfq。用真实负载的同步写尾延迟、吞吐与 CPU 时间决策。

## 验收和回滚

先在构建机的 ops 根目录设置 HOST 为单台验证节点名。保留旧代、带外控制台和现有 SSH 会话，检查独立备份、时钟、交换占用、磁盘及 /boot 空间。先构建，避免批量切换。

```bash
: "${HOST:?set HOST}"
./nix/gen.js
ref="path:$PWD/nix#nixosConfigurations"
for name in "$HOST-boot" "$HOST"; do
  nix eval --raw "$ref.$name.config.system.build.toplevel.drvPath"
  echo
done
./nix/build.js --sys "$HOST"
```

在目标机用 root 的 Bash 于变更前后各运行一次。删除声明不会自动复原旧 sysctl、队列、网卡和启动参数。先排空单节点，确认集群仍有法定多数，再在维护窗重启复核。不要在存量机上运行重装脚本。

```bash
uname -rm
zgrep -E '^CONFIG_(HZ|DEFAULT_TCP_CONG|NET_SCH_FQ|LRU_GEN_ENABLED|ZRAM_DEF_COMP|VIRTIO_NET|SCSI_VIRTIO|VIRTIO_BLK)=' /proc/config.gz
cat /proc/net/sockstat
ss -s
cat /proc/cmdline /sys/devices/system/clocksource/clocksource0/current_clocksource
getconf PAGESIZE
systemctl --failed --no-pager
journalctl -b -p err --no-pager
journalctl -b -u systemd-sysctl -u sys-tune -u auto-grow-root -u ntpd-rs --no-pager
systemctl is-active sys-tune auto-grow-root ntpd-rs easytier anydb-peers-fw
journalctl -b -u anydb-peers-fw -u rust-cache-gc --no-pager
ntp-ctl status
timedatectl status
free -h
swapon --show
zramctl
cat /proc/pressure/{cpu,memory,io}
cat /sys/kernel/mm/lru_gen/enabled /sys/kernel/mm/transparent_hugepage/{enabled,hugepages-*/enabled} 2>/dev/null
sysctl vm.swappiness vm.page-cluster vm.dirty_bytes vm.dirty_background_bytes vm.max_map_count
sysctl fs.nr_open fs.file-max fs.inotify.max_user_watches fs.epoll.max_user_watches
systemctl show anydbd anydb-compactd easytier -p Id -p ActiveState -p LimitNOFILE -p LimitNOFILESoft -p TasksMax -p OOMScoreAdjust
cat /run/nix-tune.conf
nix config show | grep -E '^(max-jobs|cores|min-free|max-free) ='
journalctl --disk-usage
systemctl list-timers --all | grep -E 'btrfs|nix-|rust-cache|tmpfiles'
df -h / /nix /boot /boot/efi
lsblk -o NAME,TYPE,SIZE,ROTA,SCHED,FSTYPE,MOUNTPOINTS
for mp in / /var/lib /tmp /boot /boot/efi; do findmnt -M "$mp"; done
if findmnt -M /mnt/db; then lsattr -d /mnt/db; fi
lsattr -d /var/lib /var/lib/anydb /tmp /var/tmp
btrfs filesystem usage /
btrfs device stats /
btrfs scrub status /
btrfs scrub limit /
cat /sys/fs/btrfs/*-*/commit_stats /sys/block/zram0/mm_stat
systemctl list-timers --all btrfs-scrub@-.timer btrfs-balance.timer nix-optimise.timer fstrim.timer
journalctl -b -u btrfs-scrub@-.service -u btrfs-balance.service --no-pager -n 20
btrfs balance status /
vmstat 1 5
if command -v iostat >/dev/null; then iostat -dx 1 5; else cat /proc/diskstats; fi
```

检查实际接口和新连接。多队列根可能显示 mq，检查叶子队列。静态双栈应有两条默认路由，依赖 RA 时看 networkd 学到的路由。IPv6 链在没有节点时应无旧许可。按节点实际角色检查服务。

```bash
ip -br addr
ip -4 route
ip -6 route
ip -6 neigh show
ip -6 route show default | while read -r dst via gw key nic rest; do
  if [[ $via == via && $key == dev ]]; then ip -6 -s neigh show to "$gw" dev "$nic"; fi
done
journalctl -b -u ipv6-neighbor --no-pager
ping -6 -c 3 -W 2 2606:4700:4700::1111
ip rule show
networkctl list
sysctl net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control net.core.default_qdisc net.ipv4.tcp_ecn
sysctl net.ipv4.tcp_shrink_window net.core.rmem_max net.core.wmem_max net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.somaxconn
sysctl net.netfilter.nf_conntrack_{count,max,buckets,udp_timeout,udp_timeout_stream}
sysctl net.ipv4.conf.all.rp_filter net.ipv4.ip_forward net.ipv6.conf.all.forwarding
sysctl net.ipv4.ip_local_port_range net.ipv4.tcp_tw_reuse net.ipv4.tcp_slow_start_after_idle
sysctl kernel.kptr_restrict kernel.dmesg_restrict net.core.bpf_jit_harden
tc -s qdisc show
ss -tin
ss -HlnmtO
nstat -az | grep -E 'RetransSegs|ListenDrops|ListenOverflows|ReqQFull|TCPMemoryPressures|Udp.*Errors'
dev=$(ip -4 route show default | awk '{for(i=1;i<NF;i++)if($i=="dev"){print $(i+1);exit}}')
if [ -n "$dev" ]; then ip -s link show "$dev"; ethtool -k "$dev"; ethtool -l "$dev"; fi
sshd -t
sshd -T | grep -E 'passwordauthentication|permitrootlogin|maxstartups|clientalive'
iptables -S ANYDB_PEERS
ip6tables -S ANYDB_PEERS
easytier-cli peer
```

从第二个管理终端设置 PUBLIC 和 MESH 为该节点的公网及隧道地址，绕过复用验证新登录。仅在已有授权的测试端点设置 PEER，使用已安装的 iperf3，勿临时开放公网端口。比较同一时段、相同流量的重传、UDP 丢包、抖动和数据库 p99，UDP 测试不能代替实际 QUIC 链路测试。

```bash
for addr in "${PUBLIC:?set PUBLIC}" "${MESH:?set MESH}"; do
  ssh -S none -o BatchMode=yes -o ConnectTimeout=8 "root@$addr" 'hostname; uptime'
done
ping -c 10 "$MESH"
iperf3 -c "${PEER:?set PEER}" -t 10 -P 2
iperf3 -c "$PEER" -t 10 -R
iperf3 -c "$PEER" -u -b 5M -l 1200 -t 10
```

新登录失败、路由缺失、时间源不足、交换持续饱和、设备错误增加或应用尾延迟明显恶化时停止扩批。用保留会话或控制台从 GRUB 启动上一个已验证代，再检查系统配置和运行期文件。回退系统代不会恢复磁盘布局、文件属性、外部同步文件或数据库内容。
