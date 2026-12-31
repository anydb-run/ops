# 阿里云 ESA 加速

在仓库根目录运行，只处理[站点配置](../site/README.md)中指向 ESA 的线路。需要同时部署 Cloudflare 时，使用站点入口。

```sh
./tool/esa/deploy.js
./tool/esa/deploy.js example.org
./tool/esa/deploy.js example.org --apply
```

省略域名会预览所有使用 ESA 的站点。写入时必须指定主域名并加 `--apply`。站点须以 CNAME 方式接入 ESA，账号配置放在 `conf/cloud/aliyun/<账号>/_.js`。

## 部署行为

- 自动获取验证 TXT 和加速目标，核对证书。证书未就绪时，检查[运维 Worker](../../cf/README.md) 的 `/cert`。
- 主域名启用 HTTPS、HTTP/3、压缩和边缘缓存。静态内容只缓存 `GET` 和 `HEAD`，时长按[站点缓存策略](../site/README.md#缓存时长)设置。开启查询参数排序，B2 回源时清空查询参数。依赖签名参数的链接需单独处理。
- 图片按浏览器能力转为 AVIF 或 WebP。动图转换后可能丢失动画，使用前先排除相关路径。
- [泛域名跳转脚本](../../lib/cloud/aliyun/esa/edge/apex.js) 保留路径和查询参数。脚本内容未变时复用已发布版本。
- 出站规则清理源站标识，保留缓存校验、压缩和跳转所需的响应头。部分字段受[平台限制](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/modify-outgoing-response-header)。
- 重跑只写入差异。删除重复记录前重新核对保留项和待删项。遇到陌生解析目标、加权解析或付费边缘函数模式时停止。
