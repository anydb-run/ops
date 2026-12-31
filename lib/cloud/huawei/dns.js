import { GlobalCredentials } from '@huaweicloud/huaweicloud-sdk-core'
import {
  CreatePublicZoneReq,
  CreatePublicZoneRequest,
  CreateRecordSetRequest,
  CreateRecordSetRequestBody,
  DnsClient,
  ListPublicZonesRequest,
  ListRecordSetsByZoneRequest,
  UpdateRecordSetReq,
  UpdateRecordSetRequest
} from '@huaweicloud/huaweicloud-sdk-dns'
import {
  REC_NAME,
  REC_TTL,
  REC_TYPE,
  REC_VALUE_LI,
  nsLiClean,
  recKey,
  strLiSame,
  txtFormat
} from 'lib/dns/record.js'

const PAGE_LIMIT = 500,
  RS_ID = 0,
  RS_NAME = 1,
  RS_TYPE = 2,
  RS_TTL = 3,
  RS_VALUE_LI = 4,
  RS_IS_DEFAULT = 5,
  recordNormLi = (type, value_li) =>
    value_li.map((val) =>
      type === 'TXT' ? txtFormat(val) : String(val).trim()
    ),
  valueLiSame = (type, left_li, right_li) =>
    strLiSame(recordNormLi(type, left_li), recordNormLi(type, right_li)),
  HUAWEI_DNS_ENDPOINT = 'https://dns.myhuaweicloud.com'

export const huaweiDnsClient = (ak, sk, endpoint = HUAWEI_DNS_ENDPOINT) =>
    DnsClient.newBuilder()
      .withCredential(new GlobalCredentials().withAk(ak).withSk(sk))
      .withEndpoint(endpoint)
      .build(),
  huaweiZoneEnsure = async (client, domain) => {
    const fqdn = domain + '.',
      list_res = await client.listPublicZones(
        new ListPublicZonesRequest().withName(fqdn).withSearchMode('equal')
      ),
      zone_li = list_res?.zones ?? [],
      found = zone_li.find(
        (zone) => String(zone.name ?? '').toLowerCase() === fqdn
      )
    if (found?.id) return [found.id, false]
    const create_res = await client.createPublicZone(
        new CreatePublicZoneRequest().withBody(
          new CreatePublicZoneReq().withName(fqdn).withZoneType('public')
        )
      ),
      zone_id = create_res?.id
    if (!zone_id) {
      throw new Error(
        'Huawei Cloud createPublicZone returned empty id: ' + fqdn
      )
    }
    return [zone_id, true]
  },
  huaweiRecordSetLi = async (client, zone_id) => {
    const out_li = []
    let offset = 0
    while (true) {
      const res = await client.listRecordSetsByZone(
          new ListRecordSetsByZoneRequest()
            .withZoneId(zone_id)
            .withLimit(PAGE_LIMIT)
            .withOffset(offset)
        ),
        rs_li = res?.recordsets ?? []
      rs_li.forEach((item) => {
        const { id, name, type, ttl, records, default: is_default } = item
        out_li.push([id, name, type, ttl, records ?? [], Boolean(is_default)])
      })
      if (rs_li.length < PAGE_LIMIT) break
      offset += PAGE_LIMIT
    }
    return out_li
  },
  huaweiNsFromRsLi = (rs_li, domain) => {
    const fqdn = domain + '.',
      ns_rs = rs_li.find(
        (row) =>
          String(row[RS_NAME] ?? '').toLowerCase() === fqdn &&
          row[RS_TYPE] === 'NS'
      ),
      ns_li = nsLiClean(ns_rs?.[RS_VALUE_LI] ?? [])
    if (ns_li.length < 2) {
      throw new Error('Huawei Cloud zone has fewer than 2 NS servers: ' + fqdn)
    }
    return ns_li
  },
  huaweiRecordSync = async (client, zone_id, rec_li, existing_li) => {
    const rs_li = existing_li ?? (await huaweiRecordSetLi(client, zone_id)),
      existing_map = new Map()
    rs_li.forEach((row) => {
      if (row[RS_IS_DEFAULT]) return
      const key = recKey(row[RS_NAME], row[RS_TYPE])
      existing_map.set(key, [row[RS_ID], row[RS_TTL], row[RS_VALUE_LI]])
    })
    let created = 0,
      updated = 0,
      unchanged = 0
    for (const rec of rec_li) {
      const fqdn = rec[REC_NAME],
        type = rec[REC_TYPE],
        ttl = rec[REC_TTL],
        value_li = rec[REC_VALUE_LI],
        cur = existing_map.get(recKey(fqdn, type))
      if (!cur) {
        await client.createRecordSet(
          new CreateRecordSetRequest(zone_id).withBody(
            new CreateRecordSetRequestBody(fqdn, type, value_li).withTtl(ttl)
          )
        )
        ++created
        continue
      }
      const [rs_id, cur_ttl, cur_value_li] = cur
      if (cur_ttl === ttl && valueLiSame(type, cur_value_li, value_li)) {
        ++unchanged
        continue
      }
      await client.updateRecordSet(
        new UpdateRecordSetRequest(zone_id, rs_id).withBody(
          new UpdateRecordSetReq()
            .withName(fqdn)
            .withType(type)
            .withTtl(ttl)
            .withRecords(value_li)
        )
      )
      ++updated
    }
    return [created, updated, unchanged]
  }
