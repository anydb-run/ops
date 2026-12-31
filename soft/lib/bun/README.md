# Bun 服务约定

- 业务代码放在 `soft/<name>/`。每个服务提供 `index.js` 和可执行的 `update.js`，配置组装及数据库初始化按需拆到 `config.js`、`database.js`。
- 更新入口调用 `import update from '../lib/bun/update.js'` 和 `await update(name, host, async (init) => settings)`。主机名由私有配置提供。回调返回可序列化的配置，只有指定 `--sql` 时 `init` 才为真。
- `--dry-run` 只构建，`--check` 在目标机预检。默认先预检再替换。`--sql` 与 `--check` 合用时先执行数据库迁移。构建仅以本服务的 `index.js` 为入口，生成单个文件，不把账户配置编进程序。
- 运行时从 `process.env.CREDENTIALS_DIRECTORY + '/config.json'` 读取配置。收到 `--check` 时检查依赖，禁止领取正式任务或执行外部写入。失败时返回非零退出码，日志不输出请求、凭据或连接串。
- 系统服务由 `nix/soft/bun.nix` 生成。每个任务拥有自己的 `ops-<name>.service`、用户和日志。程序部署到 `/opt/<name>/<name>.js`，凭据存放在 `/etc/ops-<name>/config.json`，通过 systemd 加载。
- 数据库初始化可调用 [database.js](database.js) 的默认导出 `database(init, origin, role, password_path, sql_path, grant)`。密码文件放在私有配置仓并排除版本控制。只有新角色可以生成密码。已有角色先用本机密码验证登录，缺少密码文件时应恢复原文件。`grant(tx)` 在同一事务中只授予本服务所需权限。函数返回运行账号的连接串。
- 默认按 `calendar` 创建定时器，适合定时拉平。设置 `calendar = null;` 时改为开机常驻，内部一小时后停止接单，systemd 在运行满两小时时发出终止信号，最多再给 45 秒收尾。
- [安装脚本](install.sh)按服务类型更新。程序和配置都没变化时跳过替换，仍会校正程序权限为 0644、凭据权限为 0600。切换服务类型需要先应用 Nix 配置。
  - 定时任务先暂停定时器，最多等待 60 秒让本轮任务退出，再替换文件并恢复调度。
  - 常驻服务启动后观察 3 秒，检查服务仍在运行且期间没有重启。更新前处于自动重启等待期的服务，回滚后也会重新启动。
  - 文件切换或启动检查失败时，恢复原程序、配置和运行状态。首次安装失败时移除本次新增文件。回滚范围不包括已提交的数据库迁移。

## 接入运行库

- [service.js](service.js) 负责校验启动参数、读取凭据、打开数据库、设置超时、处理预检和关闭连接。定时任务调用 `await service(name, check, run)`。常驻进程调用 `await service(name, check, run, true)`，同时在 Nix 设置 `calendar = null;`。
- `check(db, config)` 验证依赖。`run(db, config, signal)` 执行业务。常驻进程收到停止信号后应停止领取新任务，完成手头的批次并写回结果。不要把退出信号直接传给回执请求。定时任务执行一次即退出。
- [lifetime.js](lifetime.js) 支持独立使用。把接收停止信号的异步函数传给 `lifetime(run)`。运行满一小时、收到 SIGTERM 或 SIGINT 时触发信号。空闲任务可直接返回。进程正常退出后由 systemd 等待 3 秒重启。
- [pgWatch.js](pgWatch.js) 的 `pgWatch(db, channel, scan, signal)` 先订阅再扫描。回调 `scan(wake)` 返回下一次扫描前应等待的毫秒数。后台工作结束时调用 `wake()`，重复唤醒会合并。单次预检可用同一模块的 `subscribed(db, channel, wake, run)`，回调结束或抛错时都会取消订阅。任务持久化、重试和领取逻辑由业务提供，进程退出时等待在途任务。
- 系统服务和安装预检统一设置 `BUN_CONFIG_HTTP_IDLE_TIMEOUT=15`，按秒限制 Bun 的 HTTP 空闲时间。持续有数据传输的请求还需通过 `AbortSignal.timeout` 控制总时间。指定节点的 HTTPS 探测使用 [edgeRequest.js](../../../lib/http/edgeRequest.js) 并传入截止信号。
- 数据库连接超时 8 秒，建立会话后设置语句超时 15 秒。常驻任务用 [pgWait.js](pgWait.js) 限制客户端等待数据库的时间为 25 秒。超时异常向上传递，进程关闭连接后退出，下一次由数据库队列恢复。
- [mapLimit.js](../../../lib/async/mapLimit.js) 同时供脚本、常驻进程和 Worker 使用。`mapLimit(item_li, width, work)` 按输入顺序返回结果。首个异常会停止分派，等待已启动的任务结束后抛出该异常。
