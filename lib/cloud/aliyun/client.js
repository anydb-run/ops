import AlidnsClient from '@alicloud/alidns20150109'
import DomainClient from '@alicloud/domain20180129'
import { Config } from '@alicloud/openapi-client'

const ALIYUN_DNS_ENDPOINT = 'alidns.cn-hangzhou.aliyuncs.com',
  ALIYUN_DOMAIN_ENDPOINT = 'domain.aliyuncs.com',
  aliyunConfigBuild = (access_key_id, access_key_secret, endpoint) =>
    new Config({
      accessKeyId: access_key_id,
      accessKeySecret: access_key_secret,
      endpoint
    })

export const aliyunDnsClient = (
    access_key_id,
    access_key_secret,
    endpoint = ALIYUN_DNS_ENDPOINT
  ) =>
    new AlidnsClient(
      aliyunConfigBuild(access_key_id, access_key_secret, endpoint)
    ),
  aliyunDomainClient = (
    access_key_id,
    access_key_secret,
    endpoint = ALIYUN_DOMAIN_ENDPOINT
  ) =>
    new DomainClient(
      aliyunConfigBuild(access_key_id, access_key_secret, endpoint)
    )
