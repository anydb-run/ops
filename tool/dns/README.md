# DNS 迁移

将阿里云解析记录迁到华为云，并在阿里云切换域名的 NS。命令会直接写入，没有预览模式。

在仓库根目录运行。下面的 `account` 和 `global/account` 分别对应 `conf/cloud/aliyun/account/_.js` 和 `conf/cloud/huawei/global/account.js`。

```sh
./tool/dns/ns.aliyun_to_huawei.js account global/account example.org
```

脚本跳过已停用记录、非默认线路、根域名的 NS 和 SOA，以及不支持的记录类型。迁移前先核对这些记录，尤其是需要单独保留的地域解析。

迁移后用 `dig NS example.org +short` 检查委派，再核对业务记录。
