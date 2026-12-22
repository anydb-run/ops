import {
  GROUP_REC_LI,
  GROUP_SKIP_LI,
  SKIP_APEX_NS_SOA,
  SKIP_DISABLED,
  SKIP_NON_DEFAULT_LINE,
  SKIP_REASON,
  SKIP_RR,
  SKIP_TYPE,
  SKIP_UNSUPPORTED_TYPE,
  SKIP_VALUE,
  aliyunRecordGroup,
  domainClean,
  nsLiSame
} from './record.js'

const ZONE_ID = 0,
  ZONE_CREATED = 1,
  SYNC_CREATED = 0,
  SYNC_UPDATED = 1,
  SYNC_UNCHANGED = 2,
  SKIP_LABEL_MAP = new Map([
    [SKIP_DISABLED, 'disabled'],
    [SKIP_APEX_NS_SOA, 'apex NS/SOA'],
    [SKIP_UNSUPPORTED_TYPE, 'unsupported type'],
    [SKIP_NON_DEFAULT_LINE, 'non-default line']
  ]),
  SRC_NS_LI = 0,
  SRC_REC_LI = 1,
  SRC_NS_UPDATE = 2,
  DST_ZONE_ENSURE = 0,
  DST_RS_LI = 1,
  DST_REC_SYNC = 2,
  DST_NS_EXTRACT = 3

export const MIG_DOMAIN = 0,
  MIG_RAW_COUNT = 1,
  MIG_REC_COUNT = 2,
  MIG_SKIP_LI = 3,
  MIG_ZONE_ID = 4,
  MIG_ZONE_CREATED = 5,
  MIG_SYNC_STAT = 6,
  MIG_NS_LI = 7,
  MIG_NS_CHANGED = 8,
  dnsMigrate = async (raw_domain, src_fn_li, dst_fn_li, log = console.log) => {
    const domain = domainClean(raw_domain)
    if (!domain) throw new Error('Domain must not be empty')
    const current_ns_li = await src_fn_li[SRC_NS_LI](domain)
    log('Current source NS: ' + current_ns_li.join(', '))
    const raw_li = await src_fn_li[SRC_REC_LI](domain),
      grouped = aliyunRecordGroup(raw_li, domain),
      rec_li = grouped[GROUP_REC_LI],
      skip_li = grouped[GROUP_SKIP_LI]
    log(
      'Source DNS records fetched: ' +
        raw_li.length +
        ', grouped to sync: ' +
        rec_li.length +
        ', skipped: ' +
        skip_li.length
    )
    skip_li.forEach((item) => {
      const reason = SKIP_LABEL_MAP.get(item[SKIP_REASON]) ?? 'unknown'
      log(
        '  skip [' +
          reason +
          ']: ' +
          item[SKIP_RR] +
          ' ' +
          item[SKIP_TYPE] +
          ' ' +
          item[SKIP_VALUE]
      )
    })
    const zone_res = await dst_fn_li[DST_ZONE_ENSURE](domain),
      zone_id = zone_res[ZONE_ID],
      zone_created = zone_res[ZONE_CREATED]
    log(
      'Destination zone ' +
        (zone_created ? 'created' : 'found') +
        ': ' +
        zone_id
    )
    const existing_li = await dst_fn_li[DST_RS_LI](zone_id),
      sync_stat = await dst_fn_li[DST_REC_SYNC](zone_id, rec_li, existing_li)
    log(
      'Destination records synced: created=' +
        sync_stat[SYNC_CREATED] +
        ', updated=' +
        sync_stat[SYNC_UPDATED] +
        ', unchanged=' +
        sync_stat[SYNC_UNCHANGED]
    )
    const dst_ns_li = dst_fn_li[DST_NS_EXTRACT](existing_li, domain)
    log('Destination NS: ' + dst_ns_li.join(', '))
    let ns_changed = false
    if (nsLiSame(current_ns_li, dst_ns_li)) {
      log('Domain NS already points to destination.')
    } else {
      await src_fn_li[SRC_NS_UPDATE](domain, dst_ns_li, log)
      ns_changed = true
      log('Source NS updated successfully to: ' + dst_ns_li.join(', '))
    }
    return [
      domain,
      raw_li.length,
      rec_li.length,
      skip_li,
      zone_id,
      zone_created,
      sync_stat,
      dst_ns_li,
      ns_changed
    ]
  }
