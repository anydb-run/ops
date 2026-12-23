# Cloudflare Worker

在仓库根目录运行。首次发布运维 Worker 时加 `--sql` 初始化数据库，后续发布可省略。

```sh
./cf/deploy.js ops --sql
./cf/deploy.js ops
```

发布 `ops` 前，脚本根据[站点配置](../tool/site/README.md)生成 `conf/cert/DOMAIN.js`。请直接修改站点配置。定时任务负责续期和证书分发，指纹相同则跳过。

发布后访问 `/monitor` 查看节点状态，访问 `/cert` 查看证书和同步结果。

- `./cf/new.js demo` 创建 Worker。
- `./cf/sqlInit.js ops` 单独初始化数据库。
- `./cf/rm.js demo` 删除已发布的 Worker。

账号配置放在 `conf/cloud/cloudflare/`。权限、定时任务和数据库绑定见[发布与开发指南](../skill/worker.md)。

## 证书同步

`--sql` 用于新库或重复初始化同版结构。升级旧表前先核对待处理任务，按[建表和迁移规则](../skill/worker.md#清理与迁移)单独迁移，保留有效证书和监控数据。数据库无法直连时加 `--ssh <主机>`，远端需要能运行 `bun`。

- [阿里云 CDN](../lib/cloud/aliyun/cdn.js) 和 [ESA](../lib/cloud/aliyun/esa.js) 复用 ACME 证书。数据库触发器将新证书加入分发队列。旧任务完成时只更新对应的证书版本。
- [Cloudflare SaaS](../lib/cloud/cloudflare/saas.js) 使用[托管证书](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)。区域编号自动入库，多个站点共享同一区域。主机名状态、托管证书状态和失败重试[分表保存](ops/src/cert/cf/pg.sql)，不保存托管证书私钥。运维 Worker 创建缺失的主机名。
- 访问 `/cert`，在 `saas` 查看主机名和证书状态。两项均为 `active` 即可使用。时间戳以 Unix 分钟计。

部署脚本从私有账号配置读取邮箱和全局密钥，使用 [Worker Secret](https://developers.cloudflare.com/workers/configuration/secrets/) 绑定 `CF_SAAS`。定时任务通过 `fetch` 调用 Cloudflare API。密钥或区域变更后重新发布，必要时用 `./cf/deploy.js ops --refresh-saas` 强制更新绑定。全局密钥拥有账号级权限，仅给可信的运维 Worker 使用。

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

每个平台在 `lib/cloud/<服务商>/` 下实现一个文件，导出 `open`，通过 [provider](../lib/cdn/provider.js) 返回同步和清理操作。

- 同步接收 `{ domain, min }`。上传证书时另传 `crt`、`key` 和 `managed`，托管证书只需上次的主机名编号 `previous` 和验证时间 `last`。返回 `[[绑定数, 解绑数, 跳过数], 可选的远端状态, 可选的主机名验证值]`。
- 清理接收毫秒时间戳。无需清理的平台复用默认实现。

## 根域名拉平

- 按[站点配置](../tool/site/README.md#根域名拉平)选择根域名线路。首次运行前核对华为云权威服务器和现有记录，确认两种地址都能用站点域名完成 HTTPS 握手。用 `./cf/deploy.js ops --sql` 初始化并发布，后续只改配置时重新发布即可。
- 每分钟从 [flat.route](ops/src/flat/pg.sql) 最多领取 4 条线路，每次并行处理 2 条。同一批次内每个根域名只查询一次区域和初始记录，变更后单独回读核验。
- 大陆兜底线路每 2 分钟、分区运营商线路每 3 分钟、全网默认线路每 5 分钟安排一次检查。到期任务按时间和编号排队，实际间隔受积压和重试影响。增加线路前，按每类线路数除以检查周期估算每分钟的任务量，给失败重试留出余量。
- 每条线路同时查 A 和 AAAA。整批网络请求共用 20 秒超时。先用 Google 公共 DNS，失败且未超时时尝试阿里公共 DNS。大陆查询需回显指定网段。网络错误、截断、地址无效或缺少 IPv4 时保留旧记录。
- 新线路直接创建 A 和 AAAA。已有线路只接管同一根域名、同一线路、目标匹配且标记为 `ops-site` 或 `ops-esa` 的 CNAME。原地改为 A，另建 AAAA，标记为 `ops-flat`，缓存 120 秒。手动记录、未完成的变更和未知归属会阻止写入。
- 后续按地址集合比较，变更时整组替换。回读确认后才清理该线路的受管重复记录。连续两轮收到带权威 SOA 的 IPv6 空答复，才撤下受管 AAAA。
- 将 `flat.route.zone_id` 关联到 `flat.zone.id`，按 `apex` 和 `line` 查看最近成功分钟 `ok_ts`、下次执行分钟 `next_ts` 和租约截止分钟 `lease_ts`。`err` 为 1 表示解析失败，2 表示华为云操作未确认。失败从 1 分钟起退避，最长 30 分钟。检查日志中的 `cron flat ok`，并核对公网 A、AAAA、CNAME 和 HTTPS。
- 停用时移除对应的 `FLATTEN` 项并重新发布。等租约到期且任务退出后再改线上记录。停用保留最后的地址。
  - 缩减分区时先确认大陆兜底可用，再撤下停用线路的 `ops-flat` A 和 AAAA。若保留旧记录，该分区仍会优先使用旧地址。
  - 要恢复 CNAME，先核对目标和记录归属，仅撤下该线路受管的 AAAA，再将受管 A 原地改回原目标的 CNAME 并恢复 `ops-site` 标记。遇到重复或人工记录时先核实。
