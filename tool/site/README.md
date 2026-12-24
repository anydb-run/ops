# 静态站点

在仓库根目录运行。省略域名会预览全部站点。写入时必须指定完整访问域名并加 `--apply`。

```sh
./tool/site/deploy.js
./tool/site/deploy.js example.org
./tool/site/deploy.js example.org --apply
./tool/site/deploy.js 0.example.org --apply --wait
```

- `--wait` 在证书签发和域名部署期间每 15 秒复查，每个平台最多等约 10 分钟。等待期间不提前切换大陆线路。
- 不加 `--wait` 时，若大陆线路尚未就绪，脚本保留默认线路并以状态码 2 退出。确认接入条件后可重复执行。

## 配置

每个主域名对应一个私有文件 `conf/site/<域名>.js`。扫描时跳过 `_.js`，其余文件名去掉 `.js` 就是主域名。

默认导出 `[DNS 账号路径, 路由列表]`。每条路由由主机记录、线路列表和动作组成。账号路径相对于 `conf/`。

- 主域名 `@` 可按线路选择加速服务。例如，中国大陆走 [ESA](../esa/README.md)，默认走 Cloudflare，两者读取同一个 B2 桶。
- 泛域名 `*` 可通过 ESA 以 301 跳转到主域名，保留路径和查询参数。
- 每个主机记录都需要一条默认线路。同一主机的不同线路分别维护。

在 `s3/backblaze/` 配置存储账号。站点用 `page(完整访问域名, 首页文件)` 生成桶地址。桶名统一为 `site-<完整访问域名>`，总长最多 63 个字符。部署时核对存储区域及公开读取权限，通过 B2 原生下载地址 `/file/<桶名>/<文件>` 回源。

## 独立资源域名

- 在私有的 `conf/site/<主域名>.js` 里调用 `site/_/asset.js` 提供的 `assetSite(完整资源域名)`。传入完整子域名，与页面桶统一仅保留最新版本，旧版本隐藏一天后由 B2 清理。账号、区域和线路参数留在私有配置中。
- 预览只读。加 `--apply` 后，仅在 B2 确认资源桶不存在时创建公开桶并设置历史版本保留策略。发现已有私有桶、保留策略冲突或账号查询失败时停止。普通网站桶仍须预先准备好首页。
- 先接入 Cloudflare 并写入默认 CNAME。资源域名直接按文件路径回源，不参加根域名拉平和 Worker 证书分发。部署时合并同一区域已接入站点的规则，其他站点无需重复初始化。若已有的共享入口指向其他回源地址，脚本在修改规则前停止。
- 大陆线路写成 `[EDGE_ONE, 腾讯云账号路径, 接入设置]`。
  - 设为 `true` 时，在已验证且支持大陆加速的 EdgeOne 站点中查找或创建该主机名。同时配置 Cloudflare 时，[EdgeOne 规则](../lib/site/eo/rule_li.js)通过 HTTPS 连接该区域的 Cloudflare 入口，保留访问域名和原始路径。只有 Cloudflare 拼接桶名和首页文件名，避免重复改写。未配置 Cloudflare 时直接回源到区域 S3 地址。
  - 通过 [DNS 委派](https://cloud.tencent.com/document/product/1552/90437)申请免费证书，保留验证记录供续签。域名在线、归属验证完成、证书已部署且回源一致后，以访问域名发送 HTTPS 首页请求。根域名按拉平网段检查返回的 IPv4 节点，首页须返回 200 和 HTML 类型。资源桶根路径允许返回 404。验证通过后才写大陆 CNAME。等待期间默认线路继续服务，重跑同一命令可继续。
  - 填写已核实的 CNAME 可直接接入。设为 `null` 跳过大陆线路。发现未处理的大陆地址记录时先核对归属。
- 验收时用同一路径分别读取源站与加速域名，核对状态码和内容。空桶根路径返回 404 时，用已上传的文件验证。
- [发布队列](../../npm/site/pg.sql)由[常驻服务](../../soft/purge/README.md)先验证 B2，再按网址刷新和验证 Cloudflare、EdgeOne。刷新中断时保留未确认任务，防止外层缓存重新读到旧页面。
- 排查 [525](https://cloud.tencent.com/document/product/1552/135387) 时，用同一访问域名分别连接拉平记录中的节点和 Cloudflare 入口。比较未缓存页面的状态和内容，缓存命中无法验证回源握手。

## 响应头清理

- 按[云厂商目录规划](../../doc/cloud.md)维护响应头。每家只在自己的 `conf/cloud/<厂商>/<产品>/header.js` 中默认导出额外删除的头名数组，例如 `export default ['x-example-trace']`。没有补充项时写 `export default []`。
- `conf/site/_/header.js` 合并通用字段与 `conf/cloud/backblaze/b2/header.js` 中的 B2 元数据。Cloudflare 使用原生下载地址，EdgeOne 和 ESA 的 S3 回源清单另含 `x-amz-*` 中明确列出的字段。
- [公共模块](../../lib/cdn/header.js)将名称转成小写并去重，误填缓存校验、内容类型或跨域等受保护字段时停止。各平台模块跳过平台保留字段，再生成出站响应头规则。回源请求不受影响。
- [EdgeOne](https://cloud.tencent.com/document/product/1552/71011) 的每组操作最多 30 条。资源域名在同一组中保留一条跨域设置，最多删除 29 个头。节点日志和缓存状态头由平台保留。
- [ESA](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/modify-outgoing-response-header) 继续使用 `ops-response-clean` 规则，跳过平台保留前缀。[Cloudflare](https://developers.cloudflare.com/rules/transform/response-header-modification/) 使用 B2 原生下载地址，额外删除 `speculation-rules`，不改共享区域的 Speed Brain 设置。

## Cloudflare 接入

在 `cloud/cloudflare/` 配置账号，在 `cdn/cloudflare/zone/` 指定接入子域名。部署命令优先使用限定权限的令牌。仅在接口明确拒绝授权且账号配置了邮箱与全局密钥时，才用全局密钥重试。

- 先在控制台[启用 Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/)。未激活时脚本提示开通并直接返回，不写入该站点。单独更新 ESA 请使用 ESA 入口。
- 同一接入子域名可服务多个站点。站点共用同一 B2 下载域名，各自指定桶。
- 规则只匹配完整访问域名。[B2 原生下载地址需要文件名](https://www.backblaze.com/docs/cloud-storage-deliver-public-backblaze-b2-content-through-cloudflare-cdn)。共享规则将访问域名和原路径拼接到 `/file/site-` 后。仅根路径映射到首页。主站的非根路径如 `/zh/` 以 301 跳转到 `/zh`，保留查询参数，再按对象键 `zh` 回源。接入子域名和其他服务不参与匹配。静态请求无需 Worker。
- 初始化时通过[配置规则](https://developers.cloudflare.com/rules/configuration-rules/settings/#email-obfuscation)关闭主域名的电子邮件地址混淆，保留共享区域的全局设置。
- 默认开启整个区域的[共享字典压缩透传](https://developers.cloudflare.com/speed/optimization/content/shared-dictionaries/)，与分层缓存独立。源站需提供 `Use-As-Dictionary` 及相应的 `dcb` 或 `dcz` 压缩内容，普通静态文件沿用原有压缩方式。
- 启用 `SMART_TIERED_CACHE` 时检查区域的分层缓存和智能拓扑，只打开尚未启用的选项。共享区域原有的其他规则保持不变。

## 合并 Cloudflare 规则

- `./tool/site/cf.js example.org` 只预览该域名所在区域的规则。加 `--apply` 后应用差异，不改 DNS、证书或桶。域名须已接入。
- [规则编译器](../lib/site/cf/shared.js)只合并同阶段、同用途、动作参数完全相同的规则。域名排序后按条件分组，表达式超过长度限制时自动拆分。使用同一首页名称的站点共用一条回源路径重写规则。
- 配置只覆盖脚本管理的连续规则段。遇到未配置域名、手工规则穿插、禁用项或部署期间的版本变更会停止。写入后回读核对，再次运行无差异时跳过写入。
- 调整桶名前先建新桶并验证内容。改完配置后切换各条线路，确认没有旧回源再清理旧桶。规则部署不删除对象。

## 缓存时长

- 在 `conf/site/_/cache.js` 配置秒数。成功响应可写单个秒数，或分别指定 `[节点秒数, 浏览器秒数]`。三家使用[同一份策略](../../lib/cdn/cache.js)。
- 首页 `HOME` 默认 1 分钟，`METADATA_PATH_LI` 中的站点图标、清单与 `robots.txt` 使用 `METADATA`，默认 1 天。主站其他文件使用 `PAGE`，默认 5 分钟。
- 资源域名只提供哈希对象，使用 `ASSET`，默认 1 年，文件扩展名不参与判断。
- `NOT_FOUND` 单独控制 404 的节点缓存，默认 60 秒。[Cloudflare](https://developers.cloudflare.com/cache/how-to/cache-response-rules/) 同时设置 404 的浏览器时长。[EdgeOne](https://cloud.tencent.com/document/product/1552/73023) 和 [ESA](https://help.aliyun.com/zh/edge-security-acceleration/esa/api-esa-2024-09-10-createcacherule) 使用平台的状态码缓存。验收时分别核对节点命中和浏览器收到的 `Cache-Control`。
- Cloudflare 在回源前去掉访客查询参数，只给首页加固定标记，使 `/` 和 `/index.html` 可以分别缓存。

## 证书与切换

首次接入时先保留 CNAME 流程，等主机名和证书激活后再启用拉平。回退源站就绪并创建自定义主机名后，脚本更新未拉平线路的 CNAME，触发 [HTTP 证书验证](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/validate-certificates/http/)。首次签发期间 HTTPS 可能短暂不可用，等待超时可重跑同一命令。Cloudflare 托管续期，无需为它添加 `_acme-challenge`。如需验证主机名所有权，由[运维 Worker](../../cf/README.md#续签与清理)临时维护 `_cf-custom-hostname`，激活后清理。

[运维 Worker](../../cf/README.md) 分发阿里云证书，检查 Cloudflare 证书状态并在需要时重新触发验证。变更站点证书绑定后重新发布。

## 根域名拉平

- 仅对 `@` 启用。子域名和泛域名继续由站点脚本写入 CNAME。
- 在 `conf/site/<域名>.js` 导出 `FLATTEN`，每项为 `[华为云线路, 加速服务分配的目标域名, 查询网段]`。线路必须已在根域名路由中声明，目标域名末尾不加点。
  - 默认线路用 `[LINE_DEFAULT, 'edge.example.net', '']`，定期更新 Cloudflare 地址。
  - 大陆线路在 `conf/cloud/huawei/dns.js` 中按平台选取查询网段。ESA 使用 `CN_SUBNET_LI`，EdgeOne 使用 `EO_CN_SUBNET_LI`。根域名路由和 `FLATTEN` 要使用同一份线路列表。
  - 参考 [CNAMEFlattening](https://github.com/KincaidYang/CNAMEFlattening/blob/477e34283055b7cf50046878b3123d15badb151e/go/HuaweiCloud/localdns.go) 的运营商网段，先核对候选地址的 IPv4 和 IPv6 可用性。
  - [华为云线路优先级](https://support.huaweicloud.com/dns_faq/dns_faq_045.html)为运营商线路优先，其次是地域线路，最后是全网默认。不单设运营商或城市线路。查询网段只影响 CDN 返回的节点地址，不限制线路的服务地域。
- 先核对目标域名、证书和回源，再按[运维说明](../../soft/flat/README.md)更新独立拉平服务。站点脚本会跳过已接管的根域名线路，发现服务商分配的目标与配置不符时停止，避免重新写入 CNAME。
