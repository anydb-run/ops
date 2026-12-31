#!/usr/bin/env bun
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { aliyunDnsClient, aliyunDomainClient } from 'lib/cloud/aliyun/client.js'
import aliyunRecordLi from 'lib/cloud/aliyun/dns.js'
import {
  aliyunDomainNsLi,
  aliyunDomainNsUpdate
} from 'lib/cloud/aliyun/domain.js'
import {
  huaweiDnsClient,
  huaweiNsFromRsLi,
  huaweiRecordSetLi,
  huaweiRecordSync,
  huaweiZoneEnsure
} from 'lib/cloud/huawei/dns.js'
import { CONF_VAL_LI, confDefaultLoad } from 'lib/conf.js'
import { dnsMigrate } from 'lib/dns/migrate.js'

const argv = yargs(hideBin(process.argv))
    .usage(
      'Usage: $0 <aliyun_conf> <huawei_conf> <domain>\nExample: $0 account global/account example.org'
    )
    .command(
      '$0 <aliyun_conf> <huawei_conf> <domain>',
      'Migrate DNS records from Aliyun to Huawei Cloud and switch NS servers',
      (cmd) =>
        cmd
          .positional('aliyun_conf', {
            describe: 'Aliyun account under conf/cloud/aliyun/<account>/_.js',
            type: 'string'
          })
          .positional('huawei_conf', {
            describe:
              'Huawei Cloud config under conf/cloud/huawei/ (e.g. global/account)',
            type: 'string'
          })
          .positional('domain', {
            describe: 'Domain name to migrate (e.g. example.org)',
            type: 'string'
          })
    )
    .strict()
    .help()
    .parseSync(),
  [aliyun_loaded, huawei_loaded] = await Promise.all([
    confDefaultLoad('cloud/aliyun', argv.aliyun_conf),
    confDefaultLoad('cloud/huawei', argv.huawei_conf)
  ]),
  aliyun_acct = aliyun_loaded[CONF_VAL_LI],
  huawei_acct = huawei_loaded[CONF_VAL_LI],
  aliyun_ak = aliyun_acct[0],
  aliyun_sk = aliyun_acct[1],
  huawei_ak = huawei_acct[0],
  huawei_sk = huawei_acct[1],
  aliyun_dns = aliyunDnsClient(aliyun_ak, aliyun_sk),
  aliyun_domain = aliyunDomainClient(aliyun_ak, aliyun_sk),
  huawei_dns = huaweiDnsClient(huawei_ak, huawei_sk)

await dnsMigrate(
  argv.domain,
  [
    aliyunDomainNsLi.bind(null, aliyun_domain),
    aliyunRecordLi.bind(null, aliyun_dns),
    aliyunDomainNsUpdate.bind(null, aliyun_domain)
  ],
  [
    huaweiZoneEnsure.bind(null, huawei_dns),
    huaweiRecordSetLi.bind(null, huawei_dns),
    huaweiRecordSync.bind(null, huawei_dns),
    huaweiNsFromRsLi
  ]
)
