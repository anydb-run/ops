# Cloudflare Worker

在仓库根目录运行。首次发布或修改数据库函数、触发器后，用 `--sql` 先初始化数据库，再发布 Worker。只改 Worker 代码时可省略。

```sh
./cf/deploy.js ops --sql
./cf/deploy.js ops
```

- 发布 `ops` 前，[配置脚本](../tool/lib/site/cert.js)从私有 [站点配置](../tool/site/README.md)收集账号、域名和线路。直接维护 `conf/`，无需生成源码。

- 访问 `/` 一次查询节点和域名概要。访问 `/monitor` 查看节点状态，访问 `/cert` 查看证书和同步结果。
- [定时任务](ops/src/scheduled.js)每轮只打开一次 `OPS` 连接。监控和证书共用连接，Cloudflare 托管证书的成功或失败状态写回后才可释放。
- 每轮探测用 [monitor.ping_save](ops/src/monitor/pg.sql) 一次同步地址并保存结果。每天 UTC 零点随本轮写入清理过期记录。
- [cert.tick](ops/src/cert/pg.sql) 一次领取签发、DNS 验证和分发任务，首次调用同时同步站点配置。外部请求在事务提交后执行，结果按队列批量回写。

- `./cf/new.js demo` 创建 Worker。加 `--pg pg/ops` 后，生成的两个入口都导入默认绑定 `_/db/pg/HYPERDRIVE.js`。
- 发布打包启用 `workerd`、`worker` 条件，数据库驱动优先使用进程内绑定，需要 TCP 时使用 `cloudflare:sockets`。
- `./cf/sqlInit.js ops` 单独初始化数据库。
- `./cf/rm.js demo` 删除已发布的 Worker。

账号配置放在 `conf/cloud/cloudflare/`。权限、定时任务和数据库绑定见[发布与开发指南](../skill/worker.md)。

## 证书同步

`--sql` 用于新库或重复初始化同版结构。升级旧表前先核对待处理任务，按[建表和迁移规则](../skill/worker.md#清理与迁移)单独迁移，保留有效证书和监控数据。数据库无法直连时加 `--ssh <主机>`，远端需要能运行 `bun`。

- [阿里云 CDN](../lib/cloud/aliyun/cdn.js) 和 [ESA](../lib/cloud/aliyun/esa.js) 复用 ACME 证书。数据库触发器将新证书加入分发队列。旧任务完成时只更新对应的证书版本。
- [Cloudflare SaaS](../lib/cloud/cloudflare/saas.js) 使用[托管证书](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)。区域编号自动入库，多个站点共享同一区域。主机名状态、托管证书状态和失败重试[分表保存](ops/src/cert/cf/pg.sql)，不保存托管证书私钥。运维 Worker 创建缺失的主机名。
- 访问 `/cert`，在 `saas` 查看主机名和证书状态。两项均为 `active` 即可使用。时间戳以 Unix 分钟计。

- [部署脚本](../tool/lib/site/cf/secret.js)校验配置大小，使用[批量接口](https://developers.cloudflare.com/api/workers/secrets/methods/bulk-edit/)同步 `OPS_CONFIG`、`CF_SAAS` 和 `CERT_CLEAN`，分别提供站点与签发配置、托管证书账号和腾讯云清理范围。已有 Worker 在发布代码前更新，首次创建后再写入。配置未变且绑定都在时跳过。手动改过远端密钥时用 `./cf/deploy.js ops --refresh-saas` 强制同步。
- 本次升级用 `./cf/deploy.js ops --sql` 更新数据库函数。只打包或手动上传脚本不会配置密钥，其他运行环境需要单独注入。

## 续签与清理

- 所有平台按[同一规则](../lib/cdn/renew.js)计算续签时间。提前量取证书总有效期的 10%，向上取整到分钟，最短 1 天，最长 10 天。例如 7 天证书提前 1 天，90 天证书提前 9 天，365 天证书提前 10 天。
- 首次申请立即执行。自有证书以证书正文中的生效时间和到期时间计算，写入 `domain.renew_ts`。每个域名只允许一份进行中的订单。签发成功后覆盖当前证书，删除订单、授权和临时私钥，统一分发至 CDN 和 ESA。15 分钟仍未签发则取消本轮订单。
- Cloudflare 按[平台规则](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/renew-certificates/)自动续期。Worker 分别计算各张托管证书的检查时间，取最早值写入 `cf_hostname.next_ts`。窗口开启时若已换证，直接计算新窗口。仍是旧证书时每天复查，剩余不足一天时每小时复查。
- 定时任务每分钟查询数据库，只对到期主机调用云端接口。每小时在本地核对绑定。待验证的主机每五分钟复查，同一主机名一天内最多[重新触发一次验证](https://developers.cloudflare.com/api/custom-hostnames/methods/edit/)。

DNS 由[独立任务](ops/src/cert/challenge.js)处理，每分钟分别领取发布和清理任务。每个记录名只允许一个写入者。请求限时 8 秒，执行中断后租约在 2 分钟内到期。

- 根域名和泛域名共用 `_acme-challenge`。写入前保存归属，使用已有同值时保留原记录。只删除自己新增的值，下一轮读回确认。
- Cloudflare 用 HTTP 签发和续期。需要[主机名预验证](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/pre-validation/)时才临时发布 `_cf-custom-hostname`，激活或一小时后清理。CNAME 和 ESA 的验证记录不进入该队列。
- 失败后依次等待 5、10、20、40、60 分钟。第六次失败后删掉任务，24 小时后重新核对。尚未确认删除的 TXT 保留归属，同一个记录名在清理完前暂停新一轮验证。其他域名仍可签发。
- 查看 `/cert` 中的 `job`、`cdn_li` 和 `dns_li`。DNS 的 `kind` 为 1 表示 ACME，为 2 表示主机名预验证。移除站点或撤销 DNS 权限前，先确认 `dns_li` 为空。

## 新增证书平台

- 平台模块放在 `lib/cloud/<服务商>/`。签发和分发按需加载，平台内部处理分页、时间、状态与绑定检查。

- [同步接口](../lib/cdn/provider.js)接收 `domain`。上传传入 `crt`、`key` 和同批域名 `domains`，托管证书传入 `min`、`previous` 和 `last`。返回值依次为操作计数、可选的远端状态和主机名验证值。
- [清理任务](../lib/cdn/README.md)每天 UTC 00:17 读取云端清单。按服务和账号合并域名，传入毫秒时间戳和受管范围。无需清理的平台省略该操作。
