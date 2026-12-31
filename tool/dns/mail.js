#!/usr/bin/env bun
import { readFile } from 'node:fs/promises'
import { isIPv4, isIPv6 } from 'node:net'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { LINE_DEFAULT, LINE_LI } from 'conf/cloud/huawei/dns.js'
import { dnsOpen, dnsRecordSync } from 'lib/cloud/huawei/dns/record.js'
import { CONF_VAL_LI, confDefaultLoad } from 'lib/conf.js'
import { domainClean, dotEnsure } from 'lib/dns/record.js'
import { HOST_IPV4, HOST_IPV6 } from 'lib/host/flat.js'

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
  SELECTOR_RE = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/i,
  DMARC_POLICY_LI = ['none', 'quarantine', 'reject'],
  txtValClean = (raw, label) => {
    const text = String(raw ?? '').trim()
    if (/[\r\n\0]/.test(text)) {
      throw new Error('Invalid ' + label + ': control characters not allowed')
    }
    return text
  },
  dmarcRuaClean = (raw, zone) => {
    if (raw === undefined) return 'mailto:dmarc@' + zone
    const text = txtValClean(raw, 'DMARC rua')
    if (!text) return ''
    const uri_li = text.split(',').map((item) => item.trim())
    for (const uri of uri_li) {
      if (!uri || /[\s;]/.test(uri)) {
        throw new Error('Invalid DMARC rua URI: ' + raw)
      }
      const match = /^mailto:([^!]+)(?:!(\d+[kmgt]?))?$/i.exec(uri)
      if (!match) {
        throw new Error(
          'Invalid DMARC rua URI (expected mailto: address): ' + raw
        )
      }
      const addr = match[1],
        at = addr.indexOf('@')
      if (at <= 0 || at !== addr.lastIndexOf('@')) {
        throw new Error('Invalid DMARC rua email address: ' + raw)
      }
      const local = addr.slice(0, at),
        domain = domainClean(addr.slice(at + 1))
      if (
        !local ||
        !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local) ||
        local.startsWith('.') ||
        local.endsWith('.') ||
        local.includes('..') ||
        !domain ||
        !domain.includes('.')
      ) {
        throw new Error('Invalid DMARC rua email address: ' + raw)
      }
      labelsAssert(domain, uri)
    }
    return uri_li.join(',')
  },
  spfIp6CidrClean = (raw) => {
    const text = txtValClean(raw, 'SPF IPv6 CIDR'),
      parts = text.split('/')
    if (parts.length !== 2) {
      throw new Error('Invalid --spf-ip6-cidr (expected IPv6/prefix): ' + raw)
    }
    const [raw_ip, raw_prefix] = parts
    if (!isIPv6(raw_ip) || !/^\d+$/.test(raw_prefix)) {
      throw new Error('Invalid --spf-ip6-cidr (expected IPv6/prefix): ' + raw)
    }
    const prefix = Number(raw_prefix)
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > 128) {
      throw new Error(
        'Invalid --spf-ip6-cidr prefix length (expected 1..128): ' + raw
      )
    }
    const norm_ip = new URL('https://[' + raw_ip + ']/').hostname.slice(1, -1)
    return norm_ip + '/' + prefix
  },
  spfIp6CidrListParse = (raw) => {
    if (raw === undefined) return []
    const item_li = Array.isArray(raw) ? raw : [raw],
      out_li = []
    for (const item of item_li) {
      const cidr = spfIp6CidrClean(item)
      if (!out_li.includes(cidr)) out_li.push(cidr)
    }
    return out_li
  },
  labelsAssert = (fqdn, raw) => {
    if (!fqdn || fqdn.length > 253) {
      throw new Error('Invalid DNS label: ' + raw)
    }
    for (const label of fqdn.split('.')) {
      if (!label || label.length > 63 || !LABEL_RE.test(label)) {
        throw new Error('Invalid DNS label: ' + raw)
      }
    }
  },
  ipNormalize = (raw) => {
    const val = String(raw).trim()
    if (isIPv4(val)) return [4, val]
    if (isIPv6(val)) {
      return [6, new URL('https://[' + val + ']/').hostname.slice(1, -1)]
    }
    throw new Error('Invalid node IP address: ' + raw)
  },
  subFqdn = (raw, zone) => {
    const clean = domainClean(raw)
    if (!clean) throw new Error('Hostname must not be empty')
    if (/[\r\n\0]/.test(String(raw ?? ''))) {
      throw new Error('Invalid DNS label: ' + raw)
    }
    const fqdn =
      clean === zone || clean.endsWith('.' + zone) ? clean : clean + '.' + zone
    labelsAssert(fqdn, raw)
    return fqdn
  },
  dkimEntries = (dkim) => {
    if (!dkim) return []
    const entry_li =
        dkim instanceof Map ? [...dkim.entries()] : Object.entries(dkim),
      dedup = new Map()
    for (const [raw_sel, val] of entry_li) {
      const sel = String(raw_sel).trim().toLowerCase()
      if (!SELECTOR_RE.test(sel)) {
        throw new Error('Invalid DKIM selector: ' + raw_sel)
      }
      dedup.set(sel, val == null ? '' : txtValClean(val, 'DKIM TXT value'))
    }
    return [...dedup.entries()]
  },
  dkimArgParse = (raw_li, s1, s2, base_map) => {
    const map = new Map()
    for (const [k, v] of base_map ?? []) {
      map.set(String(k).trim().toLowerCase(), v)
    }
    if (s1 !== undefined) map.set('s1', s1)
    if (s2 !== undefined) map.set('s2', s2)
    for (const item of raw_li ?? []) {
      const idx = String(item).indexOf('=')
      if (idx <= 0) {
        throw new Error('Invalid --dkim entry (expected selector=txt): ' + item)
      }
      map.set(
        item.slice(0, idx).trim().toLowerCase(),
        item.slice(idx + 1).trim()
      )
    }
    return map
  },
  dkimJsonLoad = async (json_path, domain) => {
    const path = String(json_path ?? '').trim()
    if (!path) throw new Error('Missing --dkim-json path')
    let raw
    try {
      raw = await readFile(path, 'utf8')
    } catch (err) {
      throw new Error(
        'Failed to read --dkim-json (' + path + '): ' + (err?.message ?? err)
      )
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new Error(
        'Invalid JSON in --dkim-json (' + path + '): ' + (err?.message ?? err)
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid --dkim-json payload (expected JSON object)')
    }
    if (parsed.ok === false) {
      throw new Error('DKIM JSON reports ok=false: ' + path)
    }
    if (parsed.domain != null && String(parsed.domain).trim()) {
      const json_domain = domainClean(String(parsed.domain).trim()),
        target_domain = domainClean(domain)
      if (target_domain && json_domain !== target_domain) {
        throw new Error(
          'DKIM JSON domain (' +
            json_domain +
            ') does not match target domain (' +
            target_domain +
            ')'
        )
      }
    }
    if (!Array.isArray(parsed.slots)) {
      throw new Error('Missing slots array in --dkim-json: ' + path)
    }
    const map = new Map()
    for (const item of parsed.slots) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const selector = String(item.selector ?? '')
          .trim()
          .toLowerCase(),
        txt = typeof item.txt === 'string' ? item.txt.trim() : ''
      if ((selector === 's1' || selector === 's2') && txt) {
        map.set(selector, txt)
      }
    }
    if (map.size === 0) {
      throw new Error(
        'No valid s1/s2 DKIM TXT slot found in --dkim-json: ' + path
      )
    }
    return map
  },
  acctResolve = async (huawei_conf) => {
    if (huawei_conf) {
      const loaded = await confDefaultLoad('cloud/huawei', huawei_conf)
      return loaded[CONF_VAL_LI]
    }
    const ak = process.env.HUAWEI_AK?.trim(),
      sk = process.env.HUAWEI_SK?.trim(),
      endpoint = process.env.HUAWEI_DNS_ENDPOINT?.trim()
    if (!ak || !sk) {
      throw new Error(
        'Missing Huawei Cloud credentials: pass --huawei-conf or set HUAWEI_AK/HUAWEI_SK'
      )
    }
    return endpoint ? [ak, sk, endpoint] : [ak, sk]
  }

export { dkimArgParse, dkimJsonLoad }

export const mailNodeParse = (raw_li) => {
    if (!Array.isArray(raw_li) || !raw_li.length) {
      throw new Error('At least one mail node is required')
    }
    return raw_li.map((item) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const host = item.host ? domainClean(item.host) : '',
          ipv4 = item.ipv4 ? ipNormalize(item.ipv4) : null,
          ipv6 = item.ipv6 ? ipNormalize(item.ipv6) : null
        if (item.host && !host) {
          throw new Error(
            'Mail node hostname must not be empty: ' + String(item.host)
          )
        }
        if (ipv4 && ipv4[0] !== 4) {
          throw new Error('Expected IPv4 address: ' + item.ipv4)
        }
        if (ipv6 && ipv6[0] !== 6) {
          throw new Error('Expected IPv6 address: ' + item.ipv6)
        }
        if (!ipv4 && !ipv6) {
          throw new Error(
            'Mail node requires at least one IPv4 or IPv6 address'
          )
        }
        return { host, ipv4: ipv4?.[1] ?? '', ipv6: ipv6?.[1] ?? '' }
      }
      const text = String(item).trim(),
        eq = text.indexOf('=')
      if (eq === 0) {
        throw new Error('Mail node hostname must not be empty: ' + text)
      }
      const host = eq > 0 ? domainClean(text.slice(0, eq)) : ''
      if (eq > 0 && !host) {
        throw new Error('Mail node hostname must not be empty: ' + text)
      }
      const ip_part = eq >= 0 ? text.slice(eq + 1) : text,
        part_li = ip_part
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
      if (!part_li.length) {
        throw new Error('Mail node requires at least one IPv4 or IPv6 address')
      }
      let ipv4 = '',
        ipv6 = ''
      for (const part of part_li) {
        const [ver, ip] = ipNormalize(part)
        if (ver === 4) {
          if (ipv4) throw new Error('Duplicate IPv4 on mail node: ' + text)
          ipv4 = ip
        } else {
          if (ipv6) throw new Error('Duplicate IPv6 on mail node: ' + text)
          ipv6 = ip
        }
      }
      return { host, ipv4, ipv6 }
    })
  },
  mailDnsRecords = (opts) => {
    const zone = domainClean(opts?.domain)
    if (!zone || !zone.includes('.')) {
      throw new Error('Valid mail domain is required')
    }
    labelsAssert(zone, opts?.domain)
    const line = opts.line ?? LINE_DEFAULT
    if (!LINE_LI.includes(line)) throw new Error('Invalid DNS line: ' + line)
    const mx_prefix = domainClean(opts.mxPrefix ?? 'mx')
    if (!LABEL_RE.test(mx_prefix)) {
      throw new Error('Invalid MX host prefix: ' + opts.mxPrefix)
    }
    const mx_priority = opts.mxPriority ?? 10,
      mx_step = opts.mxStep ?? 10
    if (
      !Number.isInteger(mx_priority) ||
      mx_priority < 0 ||
      !Number.isInteger(mx_step) ||
      mx_step < 1
    ) {
      throw new Error('Invalid MX priority or step')
    }
    const node_li = mailNodeParse(opts.nodeLi),
      smtp_host = subFqdn(opts.smtpHost ?? 'smtp', zone),
      dmarc_policy = String(opts.dmarcPolicy ?? 'quarantine')
        .trim()
        .toLowerCase()
    if (!DMARC_POLICY_LI.includes(dmarc_policy)) {
      throw new Error('Invalid DMARC policy: ' + opts.dmarcPolicy)
    }
    const dmarc_rua = dmarcRuaClean(opts.dmarcRua, zone),
      dmarc_txt =
        opts.dmarc !== undefined
          ? txtValClean(opts.dmarc, 'DMARC TXT value')
          : 'v=DMARC1; p=' +
            dmarc_policy +
            (dmarc_rua ? '; rua=' + dmarc_rua : ''),
      spf_ip6_li = spfIp6CidrListParse(opts.spfIp6Cidr)
    if (opts.spf !== undefined && spf_ip6_li.length) {
      throw new Error('Use either --spf or --spf-ip6-cidr, not both')
    }
    const spf_txt =
        opts.spf !== undefined
          ? txtValClean(opts.spf, 'SPF TXT value')
          : 'v=spf1 mx a:' +
            smtp_host +
            (spf_ip6_li.length
              ? ' ' + spf_ip6_li.map((cidr) => 'ip6:' + cidr).join(' ')
              : '') +
            ' -all',
      rp_target = subFqdn(opts.returnPath ?? smtp_host, zone),
      bounce_host = 'b.' + zone,
      record_li = [],
      mx_host_set = new Set(),
      mx_val_li = [],
      smtp_v4_li = [],
      smtp_v6_li = []

    if (smtp_host === bounce_host) {
      throw new Error(
        'SMTP host cannot collide with bounce CNAME: ' + bounce_host
      )
    }
    if (rp_target === bounce_host) {
      throw new Error('Return-Path target cannot be ' + bounce_host)
    }

    node_li.forEach((node, idx) => {
      const host = subFqdn(node.host || mx_prefix + String(idx + 1), zone)
      if (mx_host_set.has(host)) {
        throw new Error('Duplicate MX host: ' + host)
      }
      mx_host_set.add(host)
      record_li.push(
        [host, 'A', node.ipv4 ? [node.ipv4] : [], line],
        [host, 'AAAA', node.ipv6 ? [node.ipv6] : [], line]
      )
      mx_val_li.push(String(mx_priority + idx * mx_step) + ' ' + host + '.')
      if (node.ipv4 && !smtp_v4_li.includes(node.ipv4))
        smtp_v4_li.push(node.ipv4)
      if (node.ipv6 && !smtp_v6_li.includes(node.ipv6))
        smtp_v6_li.push(node.ipv6)
    })

    if (mx_host_set.has(bounce_host)) {
      throw new Error(
        'MX host cannot collide with bounce CNAME: ' + bounce_host
      )
    }
    if (mx_host_set.has(smtp_host)) {
      throw new Error('SMTP host cannot collide with MX host: ' + smtp_host)
    }
    record_li.push(
      [smtp_host, 'A', smtp_v4_li, line],
      [smtp_host, 'AAAA', smtp_v6_li, line],
      [zone, 'MX', mx_val_li, line],
      [zone, 'TXT', spf_txt ? [spf_txt] : [], line]
    )

    if (opts.verify !== undefined) {
      const verify = txtValClean(opts.verify, 'verify TXT value')
      record_li.push([
        '_anydb-verify.' + zone,
        'TXT',
        verify ? [verify] : [],
        line
      ])
    }

    for (const [selector, val] of dkimEntries(opts.dkim)) {
      record_li.push([
        selector + '._domainkey.' + zone,
        'TXT',
        val ? [val] : [],
        line
      ])
    }

    record_li.push(
      ['b.' + zone, 'CNAME', [dotEnsure(rp_target)], line],
      ['_dmarc.' + zone, 'TXT', dmarc_txt ? [dmarc_txt] : [], line]
    )

    return record_li
  },
  mailDnsSync = async (req, opts) => {
    const ttl = opts?.ttl ?? 300
    if (!Number.isInteger(ttl) || ttl < 1) {
      throw new Error('Invalid DNS TTL: expected positive integer')
    }
    const records = mailDnsRecords(opts),
      apply = !opts?.dryRun,
      changes = await dnsRecordSync(req, records, apply, {
        owner: opts?.owner ?? 'ops-mail',
        ttl
      })
    return {
      domain: domainClean(opts.domain),
      records,
      changes,
      dryRun: !apply
    }
  }

const cli = async () => {
  const argv = yargs(hideBin(process.argv))
    .usage('Usage: $0 <domain> [options]')
    .command('$0 <domain>', 'Idempotently sync Huawei Cloud mail DNS records')
    .positional('domain', {
      describe: 'Target mail domain (e.g. anydb.run)',
      type: 'string'
    })
    .option('huawei-conf', {
      describe: 'Huawei Cloud config under conf/cloud/huawei/',
      type: 'string'
    })
    .option('node', {
      describe: 'Mail node IPv4[,IPv6] or host=IPv4[,IPv6] (repeatable)',
      type: 'array'
    })
    .option('host', {
      describe: 'Resolve node IPs from ops host inventory (repeatable)',
      type: 'array'
    })
    .option('dry-run', {
      describe: 'Compute remote DNS diff without writing changes',
      type: 'boolean',
      default: false
    })
    .option('print', {
      describe: 'Print generated DNS records as JSON without contacting Huawei',
      type: 'boolean',
      default: false
    })
    .option('verify', {
      describe: '_anydb-verify TXT token (empty string removes)',
      type: 'string'
    })
    .option('spf', {
      describe:
        'Override apex SPF TXT record (include ip6:<prefix>/64 for /64 IPv6 outbound rotation)',
      type: 'string'
    })
    .option('spf-ip6-cidr', {
      describe:
        'IPv6 CIDR for /64 IPv6 outbound rotation in default SPF (e.g. 2001:db8::/64, repeatable)',
      type: 'array'
    })
    .option('s1', {
      describe: 'DKIM TXT value for selector s1 (empty string removes)',
      type: 'string'
    })
    .option('s2', {
      describe: 'DKIM TXT value for selector s2 (empty string removes)',
      type: 'string'
    })
    .option('dkim', {
      describe: 'Custom selector=TXT DKIM record (repeatable)',
      type: 'array'
    })
    .option('dkim-json', {
      describe:
        'Path to DKIM ensure JSON output (auto-populates s1/s2 unless overridden)',
      type: 'string'
    })
    .option('return-path', {
      describe: 'CNAME target for b.<domain>',
      type: 'string'
    })
    .option('dmarc-policy', {
      describe: 'DMARC policy (none, quarantine, reject)',
      type: 'string',
      default: 'quarantine'
    })
    .option('dmarc-rua', {
      describe: 'DMARC aggregate report URI',
      type: 'string'
    })
    .option('dmarc', {
      describe: 'Override _dmarc TXT record',
      type: 'string'
    })
    .option('mx-prefix', {
      describe: 'Hostname prefix for MX records',
      type: 'string',
      default: 'mx'
    })
    .option('smtp-host', {
      describe: 'SMTP hostname under domain',
      type: 'string',
      default: 'smtp'
    })
    .option('ttl', {
      describe: 'DNS record TTL in seconds',
      type: 'number',
      default: 300
    })
    .option('line', {
      describe: 'Huawei DNS view line',
      type: 'string',
      default: LINE_DEFAULT
    })
    .strict()
    .help()
    .parseSync()

  if (!Number.isInteger(argv.ttl) || argv.ttl < 1) {
    throw new Error('Invalid --ttl: expected positive integer')
  }

  let node_li = argv.node ? argv.node.map(String) : []
  if (argv.host?.length) {
    if (node_li.length) {
      throw new Error('Use either --node or --host, not both')
    }
    const { hostLiResolve } = await import('../../nix/lib/host.js')
    node_li = hostLiResolve(argv.host.map(String)).map((row) => ({
      ipv4: row[HOST_IPV4],
      ipv6: row[HOST_IPV6]
    }))
  }

  const dkim_base = argv.dkimJson
      ? await dkimJsonLoad(argv.dkimJson, argv.domain)
      : undefined,
    opts = {
      domain: argv.domain,
      nodeLi: node_li,
      dryRun: argv.dryRun,
      verify: argv.verify,
      spf: argv.spf,
      spfIp6Cidr: argv.spfIp6Cidr?.map(String),
      dkim: dkimArgParse(argv.dkim, argv.s1, argv.s2, dkim_base),
      returnPath: argv.returnPath,
      dmarcPolicy: argv.dmarcPolicy,
      dmarcRua: argv.dmarcRua,
      dmarc: argv.dmarc,
      mxPrefix: argv.mxPrefix,
      smtpHost: argv.smtpHost,
      ttl: argv.ttl,
      line: argv.line
    }

  if (argv.print) {
    console.log(JSON.stringify(mailDnsRecords(opts), null, 2))
    return
  }

  const acct = await acctResolve(argv.huaweiConf),
    req = await dnsOpen(domainClean(argv.domain), acct),
    res = await mailDnsSync(req, opts)
  console.log(
    (res.dryRun ? '[dry-run] ' : '') +
      res.domain +
      ': ' +
      res.changes +
      ' DNS recordsets ' +
      (res.dryRun ? 'pending' : 'synced')
  )
}

if (import.meta.main) {
  await cli()
}
