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
- 通用函数按职责拆成独立的 `export default` 模块，如 `lib/time/nowMin.js` 和 `lib/dns/txtFormat.js`。
- 签名头、返回值和跨模块数据优先用数组元组。禁止在模块顶层预建 `Map` 或 `Set` 注册表，确保打包时可移除未引用的云厂商实现。
- `await import(...)` 使用静态字面量路径，配合 `Bun.build({ splitting: true })` 分块输出到 `.wrangler.dist/`。确认有任务后再加载 ACME、阿里云 CDN/CAS 等模块。

## 生产代码与测试

- 按 [JS 测试与代码审查规范](./js.md#测试与代码审查)分离生产代码和测试。依赖只能从 `test/` 指向 Worker，生产模块不得导入测试文件。
- 调度入口统一领取任务，处理函数接收已领取的批次。空批次直接结束。测试要单独推进一个队列时，在 `test/` 中领取该批次并调用同一个处理函数。
- 验证批处理时，通过输入数据控制哪些任务到期。测试单个主机时可把其他主机的执行时间设到未来，避免给生产查询增加按测试编号筛选的分支。
- 写入测试通过查询数据库或读取状态接口核对结果。用[监控测试](../test/monitorDb.test.js)的方式检查重复写入、最新状态和过期清理，避免把整批数据回传给调用方。

## 数据库访问

### 减少请求与往返

- 尽量把同一业务操作中的查询、校验、加锁和更新封装成 PostgreSQL 函数。Worker 用一次参数化调用取得结果，减少数据库请求和网络往返。
- 在库内筛选任务、排序并限制每批条数，用 `UPDATE ... RETURNING` 等语句直接返回下一步所需的字段。避免逐行查询、逐条更新或写完再查。
- 批量传参只带必要字段。用 JSON 传递 `bigint` 编号时，在库内转成文本，避免 JavaScript 丢失精度。云账号密钥留在 Worker。
- [证书调度](../cf/ops/src/cert/pg.sql)调用一次 `cert.tick` 领取签发、DNS 验证和分发任务。不同队列分别批量回写，只有上传任务需要取回证书正文和私钥。
- 涉及外部服务时，先在短事务内领取任务并提交，再由 Worker 调用外部接口。回写时同时校验任务编号和租约，避免延迟响应覆盖新任务。等待网络响应期间不得持有数据库锁。
- 在数据库调用处统计冷启动、空闲、单条和批量任务的请求次数。比较同一阶段处理不同批量时的次数，检查是否重复领取、逐条查询或写后回读。因外部操作需要单独提交的步骤，分别验证提交顺序和次数。

### 函数与初始化

- 建表语句、函数和触发器统一放在业务模块的 `pg.sql` 中，禁止把建表语句嵌入 Worker。函数定义使用 `CREATE OR REPLACE FUNCTION`，确保同一版本可重复初始化。
- [初始化脚本](../cf/sqlInit.js) 递归扫描 `cf/<path>/src/` 下的 `*.sql`，先按目录深度、再按相对路径排序。子模块依赖的公共对象放在父目录的 `pg.sql` 中。
- 脚本识别 PostgreSQL 注释、单引号字符串和 `$$` 或 `$tag$` 包裹的函数体。已有表的结构变更按[清理与迁移](#清理与迁移)处理。

### 连接与配置

- 运维 Worker 使用 TiDB Cloud 的 `ops` 库，监控和证书分别使用 `monitor` 和 `cert` 模式。
- 在 `conf/cloud/<vendor>/<engine>/` 下分开保存集群凭据和逻辑库配置。`<db>.js` 引用同目录的 `./<account>.js`，只覆盖 `database`。
- 在 [wrangler.js](../cf/ops/wrangler.js) 中声明 Hyperdrive 绑定，禁止硬编码密码或令牌。`conf` 路径相对于 `conf/`，也可用 `pg/ops` 简写。`./cf/new.js` 的 `--pg` 参数沿用同一规则。

```js
import { OPS_BINDING } from '../_/db/pg/binding.js'

export default {
  cron: '* * * * *',
  hyperdrive: {
    binding: OPS_BINDING,
    name: 'ops-pg',
    conf: 'cloud/tidb/pg/ops.js'
  }
}
```

- [绑定名](../cf/_/db/pg/binding.js)由运行入口、发布配置和建库脚本共用。默认绑定用 `import PG from '_/db/pg/HYPERDRIVE.js'`，运维库用 `import OPS from '_/db/pg/OPS.js'`。只有绑定模块调用 `pgBind`。
- HTTP 和定时任务入口静态导入绑定。匹配路由后再调用 `OPS(fn)`，每次请求或调度独立建连，业务函数接收 `sql`。禁止跨请求缓存连接或在子任务内重复建连。
- 每轮调度只向 `ctx.waitUntil` 提交一次主任务。监控、签发、分发和 Cloudflare 托管证书共用本轮连接。外部请求可并行，同一连接以完整事务为单位串行执行。
- 用 `Promise.allSettled` 等待所有使用连接的任务，包括失败后的状态写回。绑定回调退出后才释放连接。禁止将依赖 `sql` 的任务单独交给 `waitUntil`。
- [打包脚本](../cf/_/lib/bundle.js)对 Worker 启用 `workerd`、`worker` 条件。`@anydb.run/pg` 优先使用进程内绑定，连接 Hyperdrive 时用 `cloudflare:sockets`。本地脚本沿用 Bun 默认条件。
- 直接调用[数据库辅助函数](../lib/db/pg.js) `pgQ`、`pgOne`、`pgOne0`、`pgE`、`pgTx`、`pgTag`，禁止再封装成对象。`pgBind(...)` 调用点加 `/* @__PURE__ */`。

## 建表与迁移

- 建表、外键依赖、索引、任务租约和重试遵循[通用建表指南](./sql.md)。

### 清理与迁移

- 按[清理与迁移](./sql.md#清理与迁移)处理旧结构。确认当前任务和调用方已不再使用后，直接清理旧对象、旧查询和兼容逻辑，无需为历史版本保留入口。
  - `monitor` 的探测目标可从配置重建。仅在仍需查询历史探测结果时迁移相关记录，核对地址编号。
  - `cert` 迁移仍在使用的证书、未完成的任务和待清理的 DNS 记录归属。更换调度策略时，按证书有效期回填首次执行时间，避免集中触发签发。
  - 清理范围限于本次废弃的对象，避免影响其他业务。
- 一次性迁移脚本放在 `cf/<worker>/migrate/`，执行成功后立即删除，不在仓库保留。
- 临时模式和探测表统一用 `probe_` 前缀。用完以 `DROP SCHEMA ... CASCADE` 删除临时模式，交付前检查 `information_schema.schemata` 无残留、`public` 为空。
- 本机临时脚本、日志和备份放在 `/tmp/ops-*`，验证后删除。需要留档的备份另存并注明保留期限。

## 证书与定时任务

### 账号与站点

- 阿里云账号放在 `conf/cloud/aliyun/<account>/_.js`，华为云账号放在 `conf/cloud/huawei/<region>/<account>.js`。账号文件默认导出凭据 `[AK, SK]`，用 `ACCOUNT` 导出账号所有者，不写平台或本地编号。
- 修改 `conf/site/<域名>.js` 后重新发布运维 Worker。[部署脚本](../tool/lib/site/cf/secret.js)在部署前校验配置，凭据通过 Worker 密钥注入。运行时只复用配置完全一致的快照。阿里云 CDN 和 ESA 复用凭据，数据库按服务分别建账号。
- [证书库](../cf/ops/src/cert/pg.sql) 用 `cloud`、`service`、`user` 分别记录云厂商、服务和账号所有者。所有者用邮箱或 `account/user` 标识。服务通过 `cloud_id` 关联厂商，`account` 按 `(service_id, user_id)` 唯一。
- 首次调度由 `cert.tick` 调用 `cert.domain_sync`，一次同步账号、站点和分发绑定。按配置顺序返回编号，Worker 将编号和本地凭据配对并缓存。
- `task_retry` 按 `(task_type_id, subject_id)` 唯一记录当前失败状态。`attempt` 为次数，`err` 为数字码。成功、换代或耗尽时删除该行，长期恢复时间保存在所属对象上。
- `task_type` 记录任务名。`task_retry.subject_id` 随任务类型指向域名、分发绑定、记录集或托管主机名，因此不设单表外键。

### 签发与清理

- `domain.account_id` 关联 DNS 账号。`cert` 每个域名一行，保存当前证书和私钥。证书固定覆盖根域名和泛域名，无需另存覆盖关系。
- `acme_claim` 清理超时订单，领取到期任务和重试任务。`acme_finish` 按订单处理结果，单个订单校验失败只回滚该订单。调用签发接口前先提交临时私钥，响应丢失时继续查询原订单。
- `dns_batch` 按记录名领取验证值。发布和清理各自并发读取，分批调用 `dns_own` 锁定租约和原始快照。提交后只写入数据库确认的记录组，再用 `dns_finish` 一次回写结果。
- 站点移除后先停用并清理证书。待 DNS 队列清理完 TXT，再用 `domain_purge` 删除关联行及域名。重新加入配置时立即签发。

### 分发与托管

- [证书分发](../cf/ops/src/cert/cdn/pg.sql)的 `cdn` 按域名编号与 `account_id` 唯一。证书更新或启用绑定时，触发器为对应的 `cdn_job` 分配新编号。
- 上传成功后结束分发任务。[过期证书清理](../lib/cdn/README.md)独立读取云端清单，不写库、不轮询。用同一次 `waitUntil` 等待数据库和清理两条分支，删除请求须等待云端受理。
- [托管证书](../cf/ops/src/cert/cf/pg.sql)的 `cf_zone` 按远端区域标识唯一。部署脚本获取远端标识，数据库分配本地编号。共用区域的站点复用同一行。
- `cf_hostname` 按域名编号和区域编号唯一，记录主机名状态与下次巡检时间。`cf_cert` 单独保存证书状态及验证时间。主机名与证书使用[独立编码](../cf/ops/src/cert/cf/code.js)。
- 移除绑定时先删证书状态，再删绑定，最后回收无人引用的区域，同时清理对应的重试行。

### 续签与巡检

- 到期时间向下取整到分钟。用 [`renewAt`](../lib/cdn/renew.js) 计算续签提前量，取总有效期的 10%，向上取整到分钟，限制在 1 至 10 天。自有证书的续签时间写入 `domain.renew_ts`。
- 同一主机有多张托管证书时，逐张计算并将最早的检查时间写入 `cf_hostname.next_ts`。Cloudflare 未返回生效时间时，优先用平台给出的有效期，否则按默认 90 天估算。缺少到期时间时一天后重查。
- 进入续签窗口后，若平台尚未换证，按[续签与清理](../cf/README.md#续签与清理)安排下次复查。换证后按新证书重新计算。

## 提交前检查

- 在仓库根目录运行 `bun install` 安装依赖并启用 [Git 提交钩子](../.githooks/pre-commit)。用 `git config --get core.hooksPath` 核对结果为 `.githooks`。
- 将相关 JS 和 SQL 改动一起暂存，用 `git diff --cached --name-status` 核对范围。运行 `./tool/worker/unused.js` 检查受影响的 Worker，运行 `./tool/worker/unused.js --all` 检查全部 Worker。两条命令都读取暂存区，未暂存的修复不会生效。
- [提交检查](../tool/worker/README.md)按 Worker 分别追踪 `src/index.js`、`wrangler.js` 和数据库中的调用关系。测试引用和没有入口的循环调用都不能证明函数在生产中使用。发现未使用函数时，脚本打印文件、行号和函数名，以状态码 1 阻止提交。
- 逐项核对报告。删除废弃逻辑，移走测试辅助代码。遇到动态调用或 SQL 重载，核实真实入口、模式名和参数，尽量改用静态可识别的调用。修复后重新暂存并复查。
- 修改检查工具时运行 `bun test test/workerUnused.test.js`。修改数据库绑定、加载路径或打包条件后运行 `bun test test/cfPg.test.js test/treeShake.test.js cf/test/d1Compat.test.js`，验证连接释放顺序、驱动入口和压缩产物，防止误打包 `node:net`、`node:tls`。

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
