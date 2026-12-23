# 静态站点

在仓库根目录运行。省略域名会预览全部站点。写入时必须指定完整访问域名并加 `--apply`。

```sh
./tool/site/deploy.js
./tool/site/deploy.js example.org
./tool/site/deploy.js example.org --apply
```

## 配置

每个主域名对应一个私有文件 `conf/site/<域名>.js`。扫描时跳过 `_.js`，其余文件名去掉 `.js` 就是主域名。

默认导出 `[DNS 账号路径, 路由列表]`。每条路由由主机记录、线路列表和动作组成。账号路径相对于 `conf/`。

- 主域名 `@` 可按线路选择加速服务。例如，中国大陆走 [ESA](../esa/README.md)，默认走 Cloudflare，两者读取同一个 B2 桶。
- 泛域名 `*` 可通过 ESA 以 301 跳转到主域名，保留路径和查询参数。
- 每个主机记录都需要一条默认线路。同一主机的不同线路分别维护。

在 `s3/backblaze/` 配置存储账号。站点填写含桶名的 S3 地址和首页文件。部署时核对存储区域及公开读取权限，通过 B2 原生下载地址 `/file/<桶名>/<文件>` 回源。

## 独立资源域名

- 在 `conf/site/<主域名>.js` 中声明一个普通子域名，使用 `ACTION_ASSET` 和独立的公开桶。用完整访问域名预览或部署。DNS 写到父区域，子域名直接使用 CNAME。
- 复用私有配置里的 `asset(桶名, 旧版本保留天数)`。部署时检查桶的公开读取权限和历史版本策略，保留请求路径，不要求首页。空桶请先上传资源再按文件路径验证。
- Cloudflare 管理子域名的 HTTPS 证书。资源域名不参与根域名拉平、泛域名签发或 Worker 的证书分发。
- 大陆线路用 `[EDGE_ONE, 腾讯云账号路径, 接入域名]`。在 EdgeOne 确认主机名、回源和证书可用后，再填写分配的 CNAME。值为 `null` 时跳过大陆线路，仅用全网默认记录。若该线路仍有 A、AAAA 或 CNAME，脚本会停止，需先核实旧记录。

## Cloudflare 接入

在 `cloud/cloudflare/` 配置账号，在 `cdn/cloudflare/zone/` 指定接入子域名。部署命令优先使用限定权限的令牌。仅在接口明确拒绝授权且账号配置了邮箱与全局密钥时，才用全局密钥重试。

- 先在控制台[启用 Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/)。未激活时脚本提示开通并直接返回，不写入该站点。单独更新 ESA 请使用 ESA 入口。
- 同一接入子域名可服务多个站点。站点共用同一 B2 下载域名，各自指定桶。
- 规则只匹配完整访问域名。[B2 原生下载地址需要文件名](https://www.backblaze.com/docs/cloud-storage-deliver-public-backblaze-b2-content-through-cloudflare-cdn)。路径重写规则只把 `/` 映射到配置的首页，其他路径原样拼接到桶名前缀后。接入子域名和其他服务不参与匹配。静态请求无需 Worker。
- 初始化时通过[配置规则](https://developers.cloudflare.com/rules/configuration-rules/settings/#email-obfuscation)关闭主域名的电子邮件地址混淆，保留共享区域的全局设置。
- 源站响应头按 `tool/lib/site/b2.js` 中的固定列表清理。其中删除 `speculation-rules`，让本站停止向浏览器发送预取提示，保留共享区域的 [Speed Brain](https://developers.cloudflare.com/speed/optimization/content/speed-brain/) 设置。
- 默认开启整个区域的[共享字典压缩透传](https://developers.cloudflare.com/speed/optimization/content/shared-dictionaries/)，与分层缓存独立。源站需提供 `Use-As-Dictionary` 及相应的 `dcb` 或 `dcz` 压缩内容，普通静态文件沿用原有压缩方式。
- 启用 `SMART_TIERED_CACHE` 时检查区域的分层缓存和智能拓扑，只打开尚未启用的选项。共享区域原有的其他规则保持不变。

## 缓存时长

Cloudflare 共用一条路径重写规则，去掉访客查询参数，只给首页加固定标记，使 `/` 和 `/index.html` 可以分别缓存。[缓存响应规则](https://developers.cloudflare.com/cache/how-to/cache-response-rules/) 同时设置边缘和浏览器缓存，只处理 200、206 和 304。

- `/` 缓存 1 分钟。
- 根目录的 `robots.txt`、站点图标和清单缓存 1 天。
- 其他带点路径缓存 5 分钟，其余路径缓存 1 年。长缓存文件更新时应换路径，清除边缘缓存不会刷新访客浏览器。

## 证书与切换

首次接入时先保留 CNAME 流程，等主机名和证书激活后再启用拉平。回退源站就绪并创建自定义主机名后，脚本更新未拉平线路的 CNAME，触发 [HTTP 证书验证](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/validate-certificates/http/)。首次签发期间 HTTPS 可能短暂不可用，等待超时可重跑同一命令。Cloudflare 托管续期，无需为它添加 `_acme-challenge`。如需验证主机名所有权，由[运维 Worker](../../cf/README.md#续签与清理)临时维护 `_cf-custom-hostname`，激活后清理。

[运维 Worker](../../cf/README.md) 分发阿里云证书，检查 Cloudflare 证书状态并在需要时重新触发验证。变更站点证书绑定后重新发布。

## 根域名拉平

- 仅对 `@` 启用。子域名和泛域名继续由站点脚本写入 CNAME。
- 在 `conf/site/<域名>.js` 导出 `FLATTEN`，每项为 `[华为云线路, 加速服务分配的目标域名, 查询网段]`。线路必须已在根域名路由中声明，目标域名末尾不加点。
  - 默认线路用 `[LINE_DEFAULT, 'edge.example.net', '']`，定期更新 Cloudflare 地址。
  - 大陆线路复用 `conf/cloud/huawei/dns.js` 的 `CN_SUBNET_LI`。在根域名路由中用 `CN_SUBNET_LI.map(([line]) => [line, ESA])`，在 `FLATTEN` 中用 `CN_SUBNET_LI.map(([line, subnet]) => [line, target, subnet])`，两处均展开到对应列表。
  - 参考 [CNAMEFlattening](https://github.com/KincaidYang/CNAMEFlattening/blob/477e34283055b7cf50046878b3123d15badb151e/go/HuaweiCloud/localdns.go) 的运营商网段，分别用北京、上海、广东的电信、联通和移动网段代表华北、华东、华南。每条线路独立查询并写入，不混合不同地区的地址。
  - [华为云线路优先级](https://support.huaweicloud.com/dns_faq/dns_faq_045.html)为运营商线路优先，其次是地域线路，最后是全网默认。未细分的大陆流量走 `CN`，用湖北网段选取节点。每个网段只能代表一处查询位置。
- 先核对目标域名、证书和回源，再按[运维说明](../../cf/README.md#根域名拉平)发布 Worker。站点脚本会跳过已接管的根域名线路，发现服务商分配的目标与配置不符时停止，避免重新写入 CNAME。
