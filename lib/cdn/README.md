# 证书分页与自动清理

站点同步与清理共用异步生成器。按需加载对应模块后，调用方式相同。

```js
const { default: list } = await import('lib/cloud/aliyun/esa/list.js')
for await (const page of list(client, scope, managed_ids)) {
  await consume(page)
}
```

- [阿里云 ESA](../cloud/aliyun/esa/list.js) 接收请求函数和站点编号。同步时找到相同指纹就停止，更新证书前须确认受管名称唯一。
- [腾讯云 SSL](../cloud/tencent/ssl/list.js) 接收 SSL 客户端和项目编号。证书清单和 EdgeOne 加速域名分开查询。
- [阿里云 CAS](../cloud/aliyun/cas/list.js) 接收请求函数，范围填 `null`。只遍历已过期的上传订单，跨页保留绑定编号和名称索引。
- 每行的前七项为 `[证书编号, 指纹, 到期毫秒, 绑定状态, 是否纳管, 有效域名列表, 证书名称]`。缺失的指纹、时间或绑定状态为 `null`。ESA 和腾讯云还返回过期标志和证书覆盖的全部域名。ESA 另附生效时间。
- `managed_ids` 是当前账号和服务下的证书编号集合。未提供时列表不推断归属。旧版 CAS 清理调用未传集合时仍沿用账号范围，传空集合可禁止删除。
- 普通遍历按需取下一页，退出循环即停止请求。边读边删的 CAS 清理将第四个参数设为 `true`，按末页到首页的顺序读取，避免删除导致记录前移。查询失败或分页不完整时停止本轮处理。

## 自动清理

- [定时任务](../../cf/ops/src/cert/cdn/cleanup.js) 每天 UTC 00:17 按配置读取云端清单。只提交符合条件的删除请求，不轮询、不写数据库。下次巡检重新判断。证书上传成功后立即结束分发任务。
- [ESA](../cloud/aliyun/esa/clean.js) 只处理名为 `ops-根域名` 的过期上传证书。新证书须同时覆盖根域名和泛域名。删除前复查两张证书的指纹、有效期和覆盖范围。
- [腾讯云](../cloud/tencent/ssl/clean.js) 只检查自动托管的 EdgeOne 主机。先确认新证书已部署，再筛选仅覆盖该主机、别名为 `ops-主机名` 或来源为 `edgeone` 的过期证书。跳过共享、在用和已知绑定的证书。删除时要求云端再次检查资源绑定。
- 阿里云 CAS 仅清理当前站点下按域名和毫秒时间戳命名、已过期且无绑定的上传证书。
- [部署脚本](../../tool/lib/site/cf/secret.js) 根据站点配置同步 Worker 密钥 `CERT_CLEAN`。腾讯云需授权 EdgeOne 站点和域名查询、SSL 证书列表与删除，以及关联资源检查所需的服务角色。
