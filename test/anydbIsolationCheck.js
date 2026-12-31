#!/usr/bin/env bun
import check from './anydbIsolation.js'

const result = await check(
  Bun.argv.slice(2),
  (name) => Bun.env[name],
  (row) => console.log(JSON.stringify(row))
)
console.log(
  ['通过', '失败，请按轮次复核测试资源', '未验收，缺少实机授权或专用测试配置'][
    result
  ]
)
process.exitCode = result

if (result === 2) {
  console.log(
    '仅供两个专用测试租户使用。实机执行需 --live、受信 TLS 及 ANYDB_PROBE_ 前缀的进程环境变量。'
  )
  console.log(
    '提供 PG_HOST、PG_PORT、S3_HOST、S3_PORT、REGION 和 APPROVE（数据库主机:端口|对象存储主机:端口）。'
  )
  console.log(
    'A_ 和 B_ 各自提供 ORG、PG_PASSWORD、ACCESS_KEY、SECRET_KEY。预置 anydb_probe 库、probe 角色和私有无版本桶 anydb-probe-<组织>。'
  )
}
