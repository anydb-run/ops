# Cloudflare Worker 发布与开发规范

## 目录职责

- `cf/package.json` 声明各 Worker 共用的依赖。打包时按引用加载，例如数据库驱动 `@anydb.run/pg`。
- `cf/_/` 存放 Cloudflare 专用的公共模块。`_` 和 `node_modules` 是保留目录，不能作为 Worker 创建或部署。
  - `lib/` 提供接口调用、数据库连接、打包、发布和网络探测。
  - `db/` 提供共享的数据库绑定，例如 `db/pg/OPS.js`。
  - `tmpl/` 存放新建 Worker 的模板。
- `cf/ops/src/` 按业务划分目录，模块代码和对应的 `pg.sql` 放在一起。
  - `index.js` 按事件加载请求处理或定时任务。
  - `monitor/` 负责节点探测。访问 `/monitor` 查看明细。
  - `cert/` 负责签发和 DNS 清理，`cert/cdn/` 负责分发，`cert/cf/` 管理托管证书的绑定和状态编码。访问 `/cert` 查看状态。
  - `/` 展示监控和证书汇总。
- 仓库根目录的 `lib/` 存放跨运行环境复用的函数。

## 配置与本地软链约定

- 根目录通过 `package.json` 的 `link:` 依赖设置本地别名，修改源码后无需重新安装。
  - `lib` → `./lib`（通用平台无关库）
  - `conf` → `./conf`（配置）
  - `_` → `./cf/_`（CF 专用库 `_/lib/*` 与共享绑定 `_/db/*`）
  - 跨公共根目录引用统一使用 `lib/...`、`conf/...`、`_/...`。同模块内部相邻文件继续保持 `./` 或 `../` 相对路径。
- 阿里云账号放在 `conf/cloud/aliyun/<account>/_.js`，华为云账号放在 `conf/cloud/huawei/<region>/<account>.js`。账号文件只导出凭据 `[AK, SK]`，不写平台或账号编号：平台由 provider 模块的 `PLATFORM` 常量声明，本地编号由数据库 `cert.account` 分配。
- 发布运维 Worker 前，从 `conf/site/<域名>.js` 自动生成 `conf/cert/DOMAIN.js`。绑定格式为 `[[domain, dnsFn(acct, name), [cdnFn(acct, name), ...]], ...]`，`name` 是账号配置路径，Worker 按 `(PLATFORM, name)` 查或建 `cert.account` 行。同一份凭据可以出现在不同平台（例如阿里云 CDN 与 ESA），二者是两行 `account`。避免运行时全局 `Map` 注册表，未引用的云厂商实现会在打包时被完整摇树移除。
- 数据库配置分两层，与云账号同放 `conf/cloud/`。`conf/cloud/<vendor>/<engine>/<account>.js` 存放云集群凭据，`conf/cloud/<vendor>/<engine>/<db>.js` 存放逻辑库配置（供 Worker 引用），用 `./<account>.js` 引用同目录的集群文件并只覆盖 `database`。TiDB Cloud 目前是 `conf/cloud/tidb/pg/`。

## 摇树优化与按需加载约定

- 各 `package.json` 显式声明 `"sideEffects": false`（`lib/package.json` 与根目录为 `["./zx.js"]` / `["./lib/zx.js"]`）。
- 数据库辅助函数使用纯自由函数（`pgQ`、`pgOne`、`pgOne0`、`pgE`、`pgTx`、`pgTag`），禁用对象包装器。`pgBind(...)` 调用点加 `/* @__PURE__ */`。
- 通用原语拆分为单一职责的 `export default` 小模块（`lib/crypto/*`、`lib/http/rfc3986.js`、`lib/time/nowMin.js`、`lib/db/inPh.js`、`lib/retry/backoffMin.js`、`lib/dns/{domainClean,txtFormat}.js`）。
- 签名头、返回值与跨模块数据优先数组元组（如 Web Fetch `HeadersInit` 元组数组），禁止在模块顶层预先建立 `Map`/`Set` 注册表。
- 建表语句统一放在模块内的 `pg.sql`，禁止内嵌到 Worker 代码。
- `await import(...)` 使用静态字面量路径，配合 `Bun.build({ splitting: true })` 分块输出到 `.wrangler.dist/`，重模块（ACME、阿里云 CDN/CAS）仅在确实有任务时加载。

## 新建、初始化 SQL 与删除 Worker

```bash
./cf/new.js <path> [--cron "<expr>"] [--pg <db_conf>]
./cf/sqlInit.js <path> [--ssh <host>] [--binding <name>]
./cf/deploy.js <path> [--sql] [--ssh <host>]
./cf/rm.js <path>
```

- `sqlInit.js` 自动递归扫描 `cf/<path>/src/` 下所有 `*.sql` 文件，按目录深度升序（父目录 `pg.sql` 先于子目录 `pg.sql`）再按相对路径排序执行，支持 PostgreSQL 注释、单引号及 `$$` / `$tag$` PL/pgSQL 触发器函数拆分。
- 本机无法直连数据库时，可用 `--ssh <host>` 或环境变量 `OPS_SQL_SSH=<host>` 指定远端主机。用标准输入传递连接串与 SQL，避免出现在命令行参数中。

## 数据库与 Hyperdrive 规范

- 统一使用 TiDB Cloud `ops` 数据库（`conf/cloud/tidb/pg/ops.js`），监控和证书分别使用 `monitor` 和 `cert` 模式。
- 在 `wrangler.js` 中声明 Hyperdrive 绑定。`conf` 是 `conf/` 下的路径，`pg/ops` 简写与带 `.js` 的完整写法等价，`./cf/new.js --pg` 同理。

```js
export default {
  cron: '* * * * *',
  hyperdrive: {
    binding: 'OPS',
    name: 'ops-pg',
    conf: 'cloud/tidb/pg/ops.js'
  }
}
```

- Worker 内直接 `import OPS from '_/db/pg/OPS.js'`，每次 `OPS(...)` 通过 `cloudflare:workers` 取 `env` 与 `waitUntil` 建连并回收，禁止模块顶层持有 TCP 连接。同一次调度里先判断有无任务再执行的逻辑放在同一个回调内，重模块在回调内动态 `import`。
- `wrangler.js` 禁止硬编码数据库密码或 Token，统一引用 `conf/`。

## 通用建表规则

### 拆表与标识

- 建表前写清一行代表什么、靠哪些字段判重、谁负责更新、何时可以删除。业务键或生命周期不同的事实分别存放。
- 主表描述对象，关联表描述对象之间的关系，任务表只保留未完成的工作。能从关系推导出的域名、账号和平台名称不在任务中重复保存。
- 每张新表都有 `id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`，关联表和任务表也一样。自增编号只标识一行，允许跳号。
- 用 `UNIQUE` 单独约束业务键。一对一关系约束所属对象编号，多对多关系约束编号组合。参与判重的编号用 `NOT NULL`。
- 关联字段命名为 `<对象>_id`，类型与主键一致，并声明 `REFERENCES <表>(id)` 外键。只要关系能用外键表达就必须用：对象关系在库里可见、由数据库校验，不靠调用方自觉。不使用级联删除或级联更新，清理仍按子表到主表的顺序显式执行；外键负责拦住孤立行。新增关系前在事务内确认所属对象属于本次操作。
- 一个外部对象对应一个本地编号。按服务商返回的稳定标识查找或创建，禁止用扫描顺序、数组下标或手填序号分配资源编号。
- JavaScript 以 `BigInt` 或十进制字符串传递 64 位编号，输出 JSON 时使用字符串。禁止用 `Number` 中转、截断或把两个编号拼成浮点数。

### 字段类型

- 开关用 `BOOLEAN NOT NULL`，查询直接写 `WHERE active`。只有确实存在第三种含义时才允许空值，例如验证记录归属未判定、外部已有、本次新增。
- 平台、账号等配置编号用 `INTEGER`。引用本地自增行的编号用 `BIGINT`。远端 128 位标识用 `BYTEA` 保存完整 16 字节，字段命名为 `uuid`。
- 多状态字段用 `SMALLINT` 和稳定数字编码。保留 0 表示未知的外部状态。不同状态集合独立编码，只追加新编号，不复用或重排。内部状态机用 `CHECK` 限制取值。
- 调度时间统一为 `ts_minute`，即 `INTEGER` 存储从 Unix 纪元起经过的完整分钟，字段以 `_ts` 结尾。证书到期时间向下取整。网络请求超时单独用毫秒，变量以 `_ms` 结尾。
- 计数器要有上限和到达上限后的处理规则。错误保存数字码，禁止保存原始响应、堆栈和凭据。域名、证书正文等原始内容只在所属表保留一份。
- 把字段宽度、行大小、索引占用分别测量。目标库兼容 PostgreSQL 语法，不能直接用原生 PostgreSQL 的类型宽度推算目标库存储开销。

### 索引与并发

- 从查询条件、排序和返回行数确定索引。优先复用主键、唯一索引及其最左前缀。按状态筛选少量待处理行时考虑部分索引，避免给低区分度开关单独建索引。
- 领取任务按 `next_ts, id` 排序并限制批量。并发消费者使用 `FOR UPDATE SKIP LOCKED` 领取短租约。外部请求放在事务外，回写时同时匹配任务编号和租约。
- 同一分钟可能发生多次替换。任务换代必须分配新编号。旧请求完成时只能更新原任务。配置没有变化时跳过写入。
- 共享对象的创建、复用和回收必须使用一致的加锁顺序。先锁定所属对象，再变更关联。删除最后一个引用前重新检查，避免并发新增关联成为孤立行。
- 同一数据库连接按完整事务串行执行。不同对象的网络请求可以并行，清理、发布和签发分别限制并发。

### 调度时间

- 使用统一函数算出下一次执行的绝对时间，在状态变更的同一事务内写入。查询直接比较时间列和当前分钟，避免逐行解析证书、重新计算比例或调用平台接口。
- 把首次处理、正常到期和失败重试分开。正常周期按资源的完整有效期计算，不能用导入时间、上次巡检时间或剩余时间代替生效时间。
- 证书使用 [`renewAt`](../lib/cdn/renew.js) 计算提前量，取总有效期的 10%，按分钟向上取整并限制在 1 至 10 天。自有证书写入 `domain.renew_ts`，托管证书写入 `cf_hostname.next_ts`。
- 同一主机有多张托管证书时，逐张计算后取最早的检查时间。Cloudflare 未返回生效时间时优先使用平台给出的有效期，其次按托管证书默认 90 天估算。缺少到期时间时一天后重查。
- 已进入窗口而平台尚未换证时，安排未来的复查时间。测试上下限、边界前一分钟、边界当分钟、延迟导入及换证后的重新调度。
- 旧库切换调度策略时，从已有证书的生效及到期时间回填首次执行时间，避免把所有存量证书当成首次签发。

### 清理与迁移

- 每个写入口都要覆盖成功、超时、取消、重试耗尽和配置撤销。事务内按子表到主表的顺序显式清理，失败时整体回滚。
- 外部资源仍需清理时，先持久化归属，再发起变更。服务商接受请求后，下一轮回读确认，最后删除归属。撤销最后一个可用账号前完成清理。
- 失败重试统一记录在 `task_retry`：`(task_type_id, subject_id)` 唯一，`attempt` 为次数，`err` 为数字码。成功、换代或耗尽时删除该行；长期恢复时间仍保存在所属对象上。固定配置下，有效行数应由对象和关联数量决定，不能随执行次数增长。
- 建表脚本只做可重复初始化，只创建缺失的对象，不升级已有的表。修改已有表的结构时单独迁移：`monitor` 模式的数据由配置重新生成，可以删除模式后重新初始化；`cert` 模式须保留有效证书，迁移前检查未完成的任务。先演练回滚，再核对新旧业务键、覆盖关系和孤立行。禁止直接清空其他业务的模式。
- 测试至少覆盖重复初始化、重复运行、同分钟换代、并发领取、延迟响应、撤销绑定和超时清理。使用超过 JavaScript 安全整数上限的编号验证读写。

### 临时资源

- 一次性迁移脚本放在 `cf/<worker>/migrate/`，执行成功后立即删除，仓库里不保留；建表脚本继续只做可重复初始化。
- 临时 schema、探测表统一用 `probe_` 前缀，用完 `DROP SCHEMA ... CASCADE`。交付前确认 `information_schema.schemata` 没有残留、`public` 为空。
- 本机临时脚本、日志和备份放在 `/tmp/ops-*`，验证完成后删除；确实需要留档的备份另存到明确位置并写明保留期限。
- 发布产物 `.wrangler.dist/`、`.wrangler.deploy.json` 由发布脚本清理；`.wrangler/tmp/` 是本地缓存可随时删除；`.zcode/`、`.codegraph/` 不提交。
- Cloudflare 的旧 Worker 版本由平台管理，不手工删除。Hyperdrive 配置按绑定名复用；发现无人引用的配置时先确认，再删除。

## 证书表与定时任务

- [域名和证书](../cf/ops/src/cert/pg.sql)
  - `cloud`、`service`、`user` 正交保存云厂商、服务（如 dns、cdn、esa）和账号所有者（邮箱或 `account/user`），`account` 记录"某用户在某服务下的账号"：`(service_id, user_id)` 唯一，厂商经 `service.cloud_id` 取得。编号只来自自增列。
  - `task_type` 是任务名词表（`cert_issue`、`cdn_sync`、`dns_challenge`、`cf_hostname_check`），`task_retry` 按 `(任务, 主体)` 记录当前失败状态；`subject_id` 指向各任务自己的主体（域名、cdn、记录集、cf 主机名），因此不设外键。
  - `domain` 用 `account_id` 关联 DNS 账号。站点从配置移除时先停用并清理证书；DNS 队列清理完 TXT 后整行删除域名及其 `cert`、`cert_job`、`cdn`、`cf_hostname` 等关联行，重新加入配置时立即签发。
  - `cert` 每个域名一行，保存当前证书和私钥；证书固定覆盖根域名与泛域名，不再单独记录覆盖关系。
  - `cert_job` 控制签发进度，`acme_order` 保存远端订单和临时密钥，`acme_authorization` 连接订单与验证值。结束订单时删除授权和临时密钥。
  - `challenge_record_set` 按域名和记录种类唯一，`challenge_value` 按记录集和值唯一，`dns_job` 按记录集唯一。只删除已登记为自有的值。
- [Cloudflare 托管证书](../cf/ops/src/cert/cf/pg.sql)
  - `cf_zone` 按远端区域标识唯一。部署脚本从 API 获取标识，Worker 自动分配本地编号。共用区域的站点复用同一行。
  - `cf_hostname` 按主机名和区域编号唯一，记录主机名状态与下次巡检时间。`cf_cert` 独立保存证书状态及验证时间；失败重试见 `task_retry`。
  - 主机名与证书使用[独立编码](../cf/ops/src/cert/cf/code.js)。移除绑定时先删证书状态，再删绑定，最后回收无人引用的区域，重试行随同步回收。
- 领取、到期判断和清理封装在 [cert/pg.sql](../cf/ops/src/cert/pg.sql) 的函数里（`cert_job_claim`、`cdn_claim`、`dns_claim`、`renewal_domains`、`retry_jobs`、`domain_purge`、`retire_order`、`account_get`、`view_state`），Worker 每步只发一条语句；一次定时任务的所有任务共用一个连接。
- [证书分发](../cf/ops/src/cert/cdn/pg.sql)
  - `cdn` 按域名编号与 `account_id` 唯一。证书更新或启用绑定时，触发器为对应的 `cdn_job` 分配新编号。
  - 上传前校验证书覆盖范围。绑定成功后进入清理阶段，清理失败时只重试清理。调度周期见[续签与清理](../cf/README.md#续签与清理)。
- 禁止向 HTTP 接口或日志输出私钥、证书正文、验证值、数据库密码和云账号密钥。

## 发布流程与权限要求

为 `conf/cloud/cloudflare/i18n.site.js` 中的 `CF_TOKEN` 授予以下账号权限。

- 账户 → Workers Scripts → 编辑
- 账户 → Hyperdrive → 编辑
- 账户 → Account Settings → 读取

运行 `deploy.js` 后，脚本依次执行以下操作。

- 确保 `cf/` 与 Worker 自身依赖已安装。
- 如指定 `--sql`，扫描并执行模块目录下所有 `pg.sql`。
- 导入 `wrangler.js` 并按约定展开 `cron`/`hyperdrive` 简写，同步创建或更新 Hyperdrive。
- 使用 `_/lib/bundle.js` 分块打包，输出到 `.wrangler.dist/`。临时配置文件 `.wrangler.deploy.json` 包含入口路径、模块规则和跳过二次打包的选项。
- 调用 `wrangler deploy --config .wrangler.deploy.json`，在 `finally` 中清理 `.wrangler.deploy.json` 与 `.wrangler.dist/`。
- 输出访问地址（优先自定义域名，否则 `workers.dev`）。

## 发布检查

- 对修改的 JavaScript 文件运行格式检查。
- `bun test`
- `bun run lint` 和 `bun run knip`
- 若新增或修改 `pg.sql`，先执行 `./cf/sqlInit.js <path> --ssh c1` 或部署时带 `--sql --ssh c1`。
- 部署后实测 `curl -i <URL>/`、`/monitor`、`/cert` 返回 HTTP `200` 且不包含任何密钥/密码。
- 若有 `cron`，捕获 1 个周期日志确认 `outcome: "ok"`、无异常。
- 若 `wrangler deploy` 打印 `Current Version ID` 后偶发挂起，终止进程并确认无残留 `.wrangler.deploy.json` / `.wrangler.dist/`。
