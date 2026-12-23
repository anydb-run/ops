# Cloudflare Worker 发布与开发规范

在仓库根目录用 Bun 创建、初始化和发布 Worker。开发时按业务模块组织代码，尽可能把数据处理逻辑封装到 PostgreSQL 函数中，减少 Worker 发往数据库的请求次数和网络往返开销。

## 常用命令

- 创建 Worker 用 `./cf/new.js <path> [--cron "<expr>"] [--pg <db_conf>]`。
- 单独初始化数据库用 `./cf/sqlInit.js <path> [--ssh <host>] [--binding <name>]`。
- 发布用 `./cf/deploy.js <path> [--sql] [--ssh <host>]`。首次发布运维 Worker 可运行 `./cf/deploy.js ops --sql`。
- 删除已发布的 Worker 用 `./cf/rm.js <path>`。
- 本机无法直连数据库时，用 `--ssh <host>` 或 `OPS_SQL_SSH=<host>` 指定装有 Bun 的远端主机。连接串和 SQL 通过标准输入传递，避免出现在命令行参数中。

## 目录与引用

- `cf/package.json` 声明各 Worker 共用的依赖，如数据库驱动 `@anydb.run/pg`。打包时按引用加载。
- `cf/_/` 存放 Cloudflare 公共模块。`_` 和 `node_modules` 为保留目录，不能作为 Worker 创建或部署。
  - `lib/` 提供接口调用、数据库连接、打包、发布和网络探测。
  - `db/` 存放共享的数据库绑定，如 `db/pg/OPS.js`。
  - `tmpl/` 存放新建 Worker 的模板。
- `cf/<path>/src/` 按业务划分目录。以运维 Worker 的 `cf/ops/src/` 为例，`index.js` 按事件加载请求处理模块或定时任务。
  - `monitor/` 负责节点探测，`/monitor` 展示明细。
  - `cert/` 负责签发和 DNS 清理，`cert/cdn/` 负责分发，`cert/cf/` 管理托管证书的绑定和状态编码。`/cert` 展示证书状态。
  - `/` 汇总监控和证书状态。
- 根目录的 `package.json` 用 `link:` 声明本地别名。修改源码后无需重新安装。跨目录引用使用以下别名，同一模块内使用 `./` 或 `../`。
  - `lib/...` 指向 `./lib/`，存放跨运行环境复用的函数。
  - `conf/...` 指向 `./conf/`，存放配置。
  - `_/...` 指向 `./cf/_/`。

## 按需加载

- 各 `package.json` 显式声明 `"sideEffects": false`。根目录和 `lib/package.json` 分别声明 `["./lib/zx.js"]` 和 `["./zx.js"]`。
- 通用函数按职责拆成独立的 `export default` 模块，如 `lib/time/nowMin.js`、`lib/db/inPh.js` 和 `lib/retry/backoffMin.js`。
- 签名头、返回值和跨模块数据优先用数组元组。禁止在模块顶层预建 `Map` 或 `Set` 注册表，确保打包时可移除未引用的云厂商实现。
- `await import(...)` 使用静态字面量路径，配合 `Bun.build({ splitting: true })` 分块输出到 `.wrangler.dist/`。确认有任务后再加载 ACME、阿里云 CDN/CAS 等模块。

## 数据库访问

### 减少请求与往返

- 以一次业务操作为单位合并读写。需要连续查询、校验、加锁和更新时，尽量用一次参数化调用在库内完成，避免 Worker 取回中间结果后再逐步发 SQL。
- 在库内筛选任务、排序并限制每批条数，用 `UPDATE ... RETURNING` 等语句直接返回下一步所需的字段。避免逐行查询、逐条更新或写完再查。
- [证书模块](../cf/ops/src/cert/pg.sql) 中的读写操作都可按此方式合并。
  - 领取任务时，调用一次 `cert.cdn_claim` 即可将到期的绑定加入队列、批量领取任务并更新租约。只有需要上传证书的任务才返回证书正文和私钥。
  - 查询状态时，`/cert` 调用一次 `cert.view_state()` 取得域名和托管证书状态，避免逐个域名查询。
- 涉及外部服务时，先在短事务内领取任务并提交，再由 Worker 调用外部接口。回写时同时校验任务编号和租约，避免延迟响应覆盖新任务。等待网络响应期间不得持有数据库锁。
- 审查时分别检查空闲、单条和批量任务的数据库请求次数。同一批任务尽量用固定次数的请求处理。

### 函数与初始化

- 建表语句、函数和触发器统一放在业务模块的 `pg.sql` 中，禁止把建表语句嵌入 Worker。函数定义使用 `CREATE OR REPLACE FUNCTION`，确保同一版本可重复初始化。
- [初始化脚本](../cf/sqlInit.js) 递归扫描 `cf/<path>/src/` 下的 `*.sql`，先按目录深度、再按相对路径排序。子模块依赖的公共对象放在父目录的 `pg.sql` 中。
- 脚本识别 PostgreSQL 注释、单引号字符串和 `$$` 或 `$tag$` 包裹的函数体。已有表的结构变更按[清理与迁移](#清理与迁移)处理。

### 连接与配置

- 运维 Worker 使用 TiDB Cloud 的 `ops` 库，监控和证书分别使用 `monitor` 和 `cert` 模式。
- 在 `conf/cloud/<vendor>/<engine>/` 下分开保存集群凭据和逻辑库配置。`<db>.js` 引用同目录的 `./<account>.js`，只覆盖 `database`。
- 在 [wrangler.js](../cf/ops/wrangler.js) 中声明 Hyperdrive 绑定，禁止硬编码密码或令牌。`conf` 路径相对于 `conf/`，也可用 `pg/ops` 简写。`./cf/new.js` 的 `--pg` 参数沿用同一规则。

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

- 用 `import OPS from '_/db/pg/OPS.js'` 引入绑定。`OPS(...)` 从 `cloudflare:workers` 获取 `env` 和 `waitUntil`，负责建连和回收。禁止在模块顶层持有 TCP 连接。
- 同一次调度在同一个 `OPS` 回调内判断和执行任务，复用连接。同一连接按完整事务串行执行。不同对象的外部请求可以并行，清理、发布和签发分别限制并发。
- 直接调用[数据库辅助函数](../lib/db/pg.js) `pgQ`、`pgOne`、`pgOne0`、`pgE`、`pgTx`、`pgTag`，禁止再封装成对象。`pgBind(...)` 调用点加 `/* @__PURE__ */`。

## 表结构与任务管理

### 拆表与标识

- 建表前写清每行代表什么、按哪些字段判重、谁负责更新、何时可以删除。业务键或生命周期不同的数据分表保存。
- 主表描述对象，关联表描述关系，任务表只保留未完成的工作。能从关联关系取得的域名、账号和平台名称不在任务中重复保存。
- 新表统一使用 `id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`，关联表和任务表也一样。自增编号只标识一行，允许跳号。
- 用 `UNIQUE` 单独约束业务键。一对一关系约束所属对象编号，多对多关系约束编号组合。参与判重的编号用 `NOT NULL`。
- 关联字段命名为 `<对象>_id`，类型与主键一致。能用外键表达的关系必须声明 `REFERENCES <表>(id)`。新增关联前在事务内核对对象归属。禁止级联删除或更新。
- 按服务商返回的稳定标识查找或创建本地对象。一个外部对象只分配一个本地编号，禁止按扫描顺序、数组下标或手填序号分配。
- JavaScript 以 `BigInt` 或十进制字符串传递 64 位编号，输出 JSON 时使用字符串。禁止用 `Number` 中转、截断编号或把两个编号拼成浮点数。

### 字段类型

- 开关用 `BOOLEAN NOT NULL`，查询直接写 `WHERE active`。只有确实存在第三种含义时才允许空值，如验证记录归属未判定、外部已有、本次新增。
- 平台等配置编号用 `INTEGER`，引用本地对象时与其主键类型一致。远端 128 位标识用 `BYTEA` 保存完整 16 字节，字段名为 `uuid`。
- 多状态字段用 `SMALLINT`，保留 0 表示未知的外部状态。不同状态集合独立编码，只追加新编号，禁止复用或重排。内部状态机用 `CHECK` 限制取值。
- 调度时间统一用 `ts_minute`，以 `INTEGER` 存储从 Unix 纪元起经过的完整分钟，字段以 `_ts` 结尾。证书到期时间向下取整。网络请求超时用毫秒，变量以 `_ms` 结尾。
- 计数器要有上限和达到上限后的处理规则。错误只保存数字码，禁止保存原始响应、堆栈和凭据。域名、证书正文等原始内容只在所属表保留一份。
- 在目标库分别测量字段宽度、行大小和索引占用。兼容 PostgreSQL 语法的数据库可能采用不同的存储布局。

### 索引与并发

- 按查询条件、排序和返回行数设计索引。优先复用主键、唯一索引及其最左前缀。按状态筛选少量待处理行时考虑部分索引，避免给低区分度开关单独建索引。
- 并发消费者按 `next_ts, id` 排序，用 `FOR UPDATE SKIP LOCKED` 领取短租约。
- 配置未变时跳过写入。任务换代必须分配新编号，即使同一分钟内多次替换，旧请求也只能更新原任务。
- 创建、复用和回收共享对象时遵循相同的加锁顺序。先锁定所属对象，再变更关联。回收前重新检查是否仍有引用，避免遗漏并发新增的关联。

### 调度与重试

- 用统一函数计算下次执行的绝对时间，在变更状态的同一事务内写入。查询直接比较时间列和当前分钟，避免逐行解析证书、重新计算比例或调用平台接口。
- 区分首次处理、正常到期和失败重试。正常周期按资源的完整有效期计算，禁止用导入时间、上次巡检时间或剩余时间代替生效时间。
- `task_retry` 按 `(task_type_id, subject_id)` 唯一记录当前失败状态。`attempt` 为次数，`err` 为数字码。成功、换代或耗尽时删除该行，长期恢复时间保存在所属对象上。
- 配置固定时，有效行数应由对象和关联数量决定，不能随执行次数增长。

### 清理与迁移

- 每个写入口都要处理成功、超时、取消、重试耗尽和配置撤销。在事务内按子表到主表的顺序显式清理，失败时整体回滚。
- 需要清理外部资源时，先持久化归属，再发起变更。服务商接受请求后，下一轮回读确认，最后删除归属。撤销最后一个可用账号前完成清理。
- 初始化脚本只创建缺失的表。修改已有表的结构时单独迁移，先演练回滚，再核对新旧业务键、覆盖关系和孤立行。
  - `monitor` 模式的数据可从配置重新生成，确认可重建后可删除该模式并重新初始化。
  - `cert` 模式须保留有效证书，迁移前检查未完成的任务。更换调度策略时，根据存量证书的生效和到期时间回填首次执行时间，避免集中触发签发。
  - 禁止直接清空其他业务的模式。
- 一次性迁移脚本放在 `cf/<worker>/migrate/`，执行成功后立即删除，不在仓库保留。
- 临时模式和探测表统一用 `probe_` 前缀。用完以 `DROP SCHEMA ... CASCADE` 删除临时模式，交付前检查 `information_schema.schemata` 无残留、`public` 为空。
- 本机临时脚本、日志和备份放在 `/tmp/ops-*`，验证后删除。需要留档的备份另存并注明保留期限。

## 证书与定时任务

### 账号与站点

- 阿里云账号放在 `conf/cloud/aliyun/<account>/_.js`，华为云账号放在 `conf/cloud/huawei/<region>/<account>.js`。账号文件默认导出凭据 `[AK, SK]`，用 `ACCOUNT` 导出账号所有者，不写平台或本地编号。
- 修改 `conf/site/<域名>.js` 后重新发布运维 Worker，由[配置脚本](../tool/lib/site/cert.js)生成 `conf/cert/DOMAIN.js`。每个站点按 `[域名, DNS 绑定, 分发绑定列表]` 组织。同一份凭据用于阿里云 CDN 和 ESA 时，按服务分别建账号。
- [证书库](../cf/ops/src/cert/pg.sql) 用 `cloud`、`service`、`user` 分别记录云厂商、服务和账号所有者。所有者用邮箱或 `account/user` 标识。服务通过 `cloud_id` 关联厂商，`account` 按 `(service_id, user_id)` 唯一。
- Worker 调用 `cert.account_get` 一次查找或创建厂商、服务、用户和账号，取得数据库分配的账号编号。
- `task_type` 记录任务名。`task_retry.subject_id` 随任务类型指向域名、分发绑定、记录集或托管主机名，因此不设单表外键。

### 签发与清理

- `domain.account_id` 关联 DNS 账号。`cert` 每个域名一行，保存当前证书和私钥。证书固定覆盖根域名和泛域名，无需另存覆盖关系。
- `cert_job_claim` 结合 `renewal_domains` 和 `retry_jobs` 领取到期和重试任务。`cert_job` 记录签发进度，`acme_order` 保存远端订单和临时密钥，`acme_authorization` 关联订单与验证值。结束订单时用 `retire_order` 清理授权和临时密钥。
- `dns_claim` 领取 DNS 任务。`challenge_record_set` 按域名和记录种类唯一，`challenge_value` 按记录集和值唯一，`dns_job` 按记录集唯一。只删除已登记为自有的值。
- 站点移除后先停用并清理证书。待 DNS 队列清理完 TXT，再用 `domain_purge` 删除关联行及域名。重新加入配置时立即签发。

### 分发与托管

- [证书分发](../cf/ops/src/cert/cdn/pg.sql)的 `cdn` 按域名编号与 `account_id` 唯一。证书更新或启用绑定时，触发器为对应的 `cdn_job` 分配新编号。
- 上传前校验证书覆盖范围。绑定成功后进入清理阶段，清理失败时只重试清理。
- [托管证书](../cf/ops/src/cert/cf/pg.sql)的 `cf_zone` 按远端区域标识唯一。部署脚本获取远端标识，数据库分配本地编号。共用区域的站点复用同一行。
- `cf_hostname` 按域名编号和区域编号唯一，记录主机名状态与下次巡检时间。`cf_cert` 单独保存证书状态及验证时间。主机名与证书使用[独立编码](../cf/ops/src/cert/cf/code.js)。
- 移除绑定时先删证书状态，再删绑定，最后回收无人引用的区域，同时清理对应的重试行。

### 续签与巡检

- 用 [`renewAt`](../lib/cdn/renew.js) 计算续签提前量，取总有效期的 10%，向上取整到分钟，限制在 1 至 10 天。自有证书的续签时间写入 `domain.renew_ts`。
- 同一主机有多张托管证书时，逐张计算并将最早的检查时间写入 `cf_hostname.next_ts`。Cloudflare 未返回生效时间时，优先用平台给出的有效期，否则按默认 90 天估算。缺少到期时间时一天后重查。
- 进入续签窗口后，若平台尚未换证，按[续签与清理](../cf/README.md#续签与清理)安排下次复查。换证后按新证书重新计算。

## 发布与检查

### 发布前

- 为 `conf/cloud/cloudflare/i18n.site.js` 中的 `CF_TOKEN` 授予以下账号权限。
  - 账户 → Workers Scripts → 编辑
  - 账户 → Hyperdrive → 编辑
  - 账户 → Account Settings → 读取
- 按 [JavaScript 规范](./js.md) 检查改动过的文件格式，运行 `bun test`、`bun run lint` 和 `bun run knip`。
- 数据库测试覆盖重复初始化、重复运行、同分钟换代、并发领取、延迟响应、撤销绑定和超时清理。用超过 JavaScript 安全整数上限的编号验证读写。
- 续签测试覆盖提前量上下限、窗口开启前一分钟、开启当分钟、延迟导入和换证后的重新调度。
- 新增或修改 `pg.sql` 后，先运行 `./cf/sqlInit.js <path> --ssh c1`，或发布时带 `--sql --ssh c1`。本机能直连时可省略 `--ssh c1`。

### 发布与核验

- [发布脚本](../cf/deploy.js) 检查依赖，按选项初始化数据库，解析 `wrangler.js`，同步 Hyperdrive 绑定，分块打包并调用 `wrangler deploy`。发布后优先输出自定义域名，否则输出 `workers.dev` 地址。
- 用 `curl -i <URL>/` 检查运维 Worker 首页，同时检查 `/monitor` 和 `/cert`，均应返回 HTTP `200`。HTTP 响应和日志禁止包含私钥、证书正文、验证值、数据库密码和云账号密钥。
- 配置了定时任务时，观察一个完整周期的日志，确认 `outcome: "ok"` 且无异常。
- 若 `wrangler deploy` 打印 `Current Version ID` 后挂起，终止进程并确认发布脚本已清理 `.wrangler.deploy.json` 和 `.wrangler.dist/`。
- `.wrangler/tmp/` 是可删除的本地缓存。`.zcode/` 和 `.codegraph/` 不提交。
- Cloudflare 管理旧 Worker 版本，无需手工删除。Hyperdrive 按配置名 `name`（如 `ops-pg`）复用，`binding`（如 `OPS`）是 Worker 内的引用名。删除配置前先确认已无引用。
