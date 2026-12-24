# 云厂商目录规划

## 查找代码和配置

- 同一家厂商的产品放在同一个目录。公共仓库用 `lib/cloud/<厂商>/<产品>/` 存实现，私有仓库用 `conf/cloud/<厂商>/<产品>/` 存配置，两个仓库使用相同的厂商名和产品名。
- 一个产品按功能拆文件。例如，修改 EdgeOne 响应头时，先看 `conf/cloud/tencent/edgeone/header.js`，规则转换见 [header.js](../lib/cloud/tencent/edgeone/header.js)。同一个产品的回源、缓存、刷新、证书操作也归入该产品目录。
- 厂商内多个产品共用的鉴权和请求签名放在该厂商目录下。账号凭据只在私有仓库保存一份，产品配置按需引用。站点配置按域名组织，选择线路、账号、桶和策略。
- 多家厂商共用的逻辑按功能归入 `lib/cdn/`、`lib/dns/` 等目录。公共策略不依赖厂商接口，选择适配器的逻辑集中在功能入口。平台之间通过上层流程配合，例如申请证书时由流程调用华为云 DNS 完成验证。
- 命令入口、发布脚本和 Worker 保留在各自的运行环境中。按配置选择产品，使用带固定路径的动态导入，避免把其他平台的客户端和私有配置一起载入。

## 已落地的响应头清理

- [公共逻辑](../lib/cdn/header.js)负责保护必要字段、归一化和去重。`conf/site/_/header.js` 组合通用字段与回源清单。
- `conf/cloud/backblaze/b2/header.js` 维护源站返回的 B2 元数据。
- [阿里云 ESA](../lib/cloud/aliyun/esa/header.js)、[腾讯云 EdgeOne](../lib/cloud/tencent/edgeone/header.js)、[Cloudflare CDN](../lib/cloud/cloudflare/cdn/header.js) 各自将清单转换成平台动作。各自的补充项在私有仓库同路径的 `header.js` 中，写法见[站点配置](../tool/site/README.md#响应头清理)。
- [跨平台测试](../test/siteHeader.test.js)检查公共字段、平台差异和资源跨域设置。

## 公共模块

- [Cloudflare 请求](../lib/cloud/cloudflare/api.js)由站点初始化、缓存刷新和 Worker 共用。管理令牌只由部署机的[授权模块](../lib/cloud/cloudflare/cacheToken.js)使用。
- [数据库连接串](../lib/db/pgConnUrl.js)由发布脚本、服务初始化和 Worker 数据库初始化共用。[并发控制](../lib/async/mapLimit.js)用于节点探测、证书分发和缓存校验。
- [常驻与定时服务](../soft/lib/bun/README.md)共用启动、更新和超时管理。Worker 只引用跨运行环境的功能模块。

## 缓存策略与刷新

- `conf/site/_/cache.js` 定义站点和资源域名的时长。[缓存策略](../lib/cdn/cache.js)返回默认时长、按路径覆盖的时长、按响应状态码覆盖的时长。成功响应的时长统一为 `[节点秒数, 浏览器秒数]`。状态码覆盖独立生效。
- 每个产品的 `cache.js` 把策略转换为平台动作。[Cloudflare](../lib/cloud/cloudflare/cdn/cache.js) 用响应规则区分状态和重写后的路径。[EdgeOne](../lib/cloud/tencent/edgeone/cache.js) 生成节点、浏览器和状态码缓存动作。[ESA](../lib/cloud/aliyun/esa/cache.js) 生成互斥的首页、元数据、普通文件规则，并为每条规则指定 404 缓存时间。
- [缓存刷新](../lib/cdn/purge.js)按线路选择产品。每个产品的 `purge.js` 提供 `limit`、`open(运行凭据)` 和 `purge(上下文, 网址列表)`。[部署入口](../soft/purge/config.js)解析账号与区域。[刷新服务](../soft/purge/README.md)分批提交网址并逐层验证。
- [发布函数](../npm/site/pg.sql)在切换清单时对比同一站点上一版的对象。首次发布、普通新增路径和内容寻址资源跳过刷新。重新启用的固定路径也要刷新，避免命中旧版本。新增语言入口主动刷新，避免缓存的 404 影响首页跳转。

## 泛域名跳转

- [跳转逻辑](../lib/cdn/edge/apex.js)将匹配的子域名跳转到主域名，保留路径和查询参数，去掉原端口。例外域名继续正常请求。
- [构建入口](../lib/cdn/edge/redirect.js)对例外列表排序、去重，只把主域名与例外列表传给[内存打包器](../lib/cdn/edge/build.js)。编译和压缩都使用 Bun，只有一个脚本产物。边缘脚本不读取账号配置。
- [ESA 入口](../lib/cloud/aliyun/esa/edge/apex.js)导出请求处理函数，[EdgeOne 入口](../lib/cloud/tencent/edgeone/edge/apex.js)注册请求事件。各产品的 `redirect.js` 负责检查归属、判断代码是否改变、发布并维护触发条件。ESA 的触发条件由同产品的 `optimize.js` 配置。

## 站点初始化

- [Cloudflare 区域](../lib/cloud/cloudflare/zone.js)、[EdgeOne 客户端和区域](../lib/cloud/tencent/edgeone/open.js)、[ESA 客户端](../lib/cloud/aliyun/esa/open.js)由站点初始化和刷新流程复用。
- [华为云 DNS](../lib/cloud/huawei/dns/record.js)维护解析记录。[B2 桶](../lib/cloud/backblaze/b2/bucket.js)负责授权、创建和历史版本校验。[B2 发布权限](../lib/cloud/backblaze/b2/publish.js)复用已查询的桶信息配置跨域和上传权限。
- [站点入口](../tool/lib/site/deploy.js)保留跨平台操作顺序、证书就绪检查及线路切换。[测试](../test/cloudPolicy.test.js)直接运行两份压缩脚本并检查各家缓存和刷新配置。
