# 证书分发与清理

- [分发任务](../../cf/ops/src/cert/cdn/sync.js)只处理已领取的绑定。一个账号在同一批次内复用服务实例。上传失败由数据库安排重试，换证会生成新的任务编号。
- [清理任务](../../cf/ops/src/cert/cdn/cleanup.js)每天 UTC 00:17 直接读取云端清单。只等待删除请求返回，不保存任务编号、不轮询、不写库。下轮从云端重新判断。
- 账号配置来自私有的 `conf/`。删除权限只授予维护对应业务的账号。缺少归属、有效替代证书或必要的绑定信息时保留原证书。
- [分页函数](page_li.js)按需读取一页。边读边删的清单先确定总数，再从末页向前处理，避免删除使下一页前移。页长或总数异常时终止当前清单。

## 阿里云

- [CDN 分发](../cloud/aliyun/cdnSync.js)仅处理目标根域名及其一级子域名。同一批共享加速域名、HTTPS 绑定和指纹查询。跳过相同证书，保留范围外的 HTTPS 配置。
- [CAS 清理](../cloud/aliyun/cas/clean.js)只接受名称为 `ops-主机名-13位毫秒时间戳`、覆盖当前根域名及泛域名的上传证书。旧名称无法确认归属时保留。用[上传订单](https://api.aliyun.com/api/cas/2020-04-07/ListUserCertificateOrder)的 `Upload` 和 `Expired` 判断，按编号及名称排除[云资源绑定](https://api.aliyun.com/api/cas/2020-04-07/ListCloudResources)和 CDN 正在使用的证书。
- [ESA 分发](../cloud/aliyun/esa/sync.js)按站点读取[证书清单](https://api.aliyun.com/api/ESA/2024-09-10/ListCertificates)，指纹相同且可用时跳过。只更新唯一的受管上传证书。
- [ESA 清理](../cloud/aliyun/esa/clean.js)扫描结束后再删除，每个站点每轮最多检查 10 个候选。只处理同名 `ops-根域名` 的过期上传证书。用[详情](https://api.aliyun.com/api/ESA/2024-09-10/GetCertificate)复核新旧证书编号、指纹、有效期与覆盖范围。

## 腾讯云

- [EdgeOne](../../tool/lib/site/edgeCert.js)自行申请和续签免费证书。[清理范围](../../tool/lib/site/cf/secret.js)仅包含配置为自动接入的具体主机。跳过泛域名、手动 CNAME 和停用线路。
- [SSL 清理](../cloud/tencent/ssl/clean.js)按账号扫描过期服务端证书，时间按东八区解析。只处理别名为 `ops-主机名` 且只覆盖该主机的证书。自动签发不保证附带此别名，未标记的证书保留。
- 确认主机在线、归属验证完成、新证书已部署且有效，再按编号复核旧证书。跳过当前部署、共享或已有资源绑定的证书。
- [删除请求](https://cloud.tencent.com/document/api/400/41675)始终传 `IsCheckResource=true`，需要服务角色 `SSL_QCSLinkedRoleInReplaceLoadCertificate`。请求受理后仍可能因关联资源被拒绝。禁止关闭检查重试。

## Cloudflare

- [托管证书](../cloud/cloudflare/saas.js)由平台续签和回收。Worker 只维护主机名、验证记录和巡检状态。
- [定时入口](../../cf/ops/src/index.js)用一次 `waitUntil` 等待全部任务。清理与数据库工作各自处理失败，任何一方结束都不会提前释放另一方的工作。
