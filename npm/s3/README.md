# 静态文件上传

从 WebC 的内存产物或磁盘目录生成清单。调用方选出变更项，传入写入函数，上传器负责并发、重试和取消。

```js
import { S3Client } from 'bun'
import { memoryInventory, upload } from '@webc.site/s3'

const [asset_map] = result.s3,
  file_li = memoryInventory(asset_map),
  client = new S3Client({
    endpoint: Bun.env.S3_ENDPOINT,
    region: Bun.env.S3_REGION,
    bucket: Bun.env.S3_BUCKET,
    accessKeyId: Bun.env.S3_ACCESS_KEY_ID,
    secretAccessKey: Bun.env.S3_SECRET_ACCESS_KEY
  }),
  put = (key, bytes, type) => client.write(key, bytes, { type })

await upload(put, asset_map, file_li, 16)
```

- 内存产物用 `memoryInventory(file_map)` 和 `upload(put, file_map, file_li, parallel)`。每个对象键对应 `[字节, MIME 类型]`。
- 磁盘目录用 `await diskInventory(root, type)` 和 `await diskUpload(put, root, file_li, parallel)`。由 `type(key)` 返回 MIME 类型。
- 清单按路径的 UTF-8 字节排序，每项为 `[路径, 摘要, MIME 类型]`。摘要覆盖类型和文件内容。上传前重新核对摘要。
- `put(key, bytes, type, digest)` 写入一个对象，失败时抛出异常。凭据从构建目录外读取。并发数默认 16，范围为 1 到 128。
- 两个上传函数都可在并发数后依次传入 `uploaded(key, bytes, elapsed)`、`retrying(key, attempt, delay)`、`reuse(key, digest, type, retrying)` 和 `signal`。成功回调中的大小以字节计，耗时和等待时间以毫秒计。若 `reuse` 返回 `true`，直接跳过写入。
- 临时错误最多重试 5 次。取消或失败时停止分派并中断重试等待，等正在执行的写入结束后抛出错误。已写入的对象保留。
