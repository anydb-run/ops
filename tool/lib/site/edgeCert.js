import domainClean from 'lib/dns/domainClean.js'
import { LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { dnsSync } from 'lib/cloud/huawei/dns/record.js'

const EMPTY = 'OperationDenied.FreeCertificateVerificationIsEmpty',
  VERIFYING = 'FailedOperation.ApplyCertDnsVerificationFailed',
  proofRead = async (req, name) => {
    const fqdn = name + '.',
      { recordsets, metadata } = await req(
        'GET',
        '?search_mode=equal&name=' + encodeURIComponent(fqdn) + '&limit=500'
      )
    if (metadata?.total_count > recordsets.length || recordsets.length === 500)
      throw Error('Incomplete DNS response')
    const rows = recordsets.filter((r) => r.name.toLowerCase() === fqdn)
    if (!rows.length) return
    const [r] = rows
    if (
      rows.length !== 1 ||
      r.line !== LINE_DEFAULT ||
      r.type !== 'CNAME' ||
      r.records?.length !== 1 ||
      r.description !== 'ops-site' ||
      r.status !== 'ACTIVE' ||
      !domainClean(r.records[0]).endsWith('.eoacme0.com')
    )
      throw Error('Preserving conflicting EdgeOne validation record')
    return domainClean(r.records[0])
  },
  challenge = async (client, ZoneId, Domain, zone, req, empty) => {
    const label = '_dnsauth.' + Domain.slice(0, -zone.length - 1),
      name = label + '.' + zone,
      before = await proofRead(req, name)
    if (before && !empty) return
    const { DnsVerification: proof } = await client.ApplyFreeCertificate({
        ZoneId,
        Domain,
        VerificationMethod: 'dns_challenge'
      }),
      target = domainClean(proof?.RecordValue)
    if (
      proof?.RecordType !== 'CNAME' ||
      ![label, name].includes(domainClean(proof.Subdomain)) ||
      !/^[a-z0-9_.-]+\.eoacme0\.com$/.test(target)
    )
      throw Error('Unexpected EdgeOne validation record')
    if (before && before !== target)
      throw Error('Preserving existing validation record')
    await dnsSync(req, [[name, 'CNAME', target, LINE_DEFAULT]], true)
  }

// A certificate deployment can take several polls to appear in the hostname response.
export default (client, ZoneId, Domain, zone, req, apply) => {
  let requested = false,
    submitted = false
  return async (certificate) => {
    if (
      certificate?.Mode &&
      certificate.Mode !== 'disable' &&
      certificate.List?.some(
        (c) => c.Status === 'deployed' && Date.parse(c.ExpireTime) > Date.now()
      )
    )
      return true
    if (
      certificate?.List?.some(
        (c) =>
          ['failed', 'issued'].includes(c.Status) ||
          (c.Status === 'deployed' && !(Date.parse(c.ExpireTime) > Date.now()))
      )
    )
      throw Error('Check EdgeOne certificate status')
    if (
      !apply ||
      submitted ||
      certificate?.List?.length ||
      (certificate?.Mode && certificate.Mode !== 'disable')
    )
      return false
    let issued
    try {
      issued = await client.CheckFreeCertificateVerification({ ZoneId, Domain })
    } catch (e) {
      if (e.code !== EMPTY && e.code !== VERIFYING) throw e
      if (!requested) {
        await challenge(client, ZoneId, Domain, zone, req, e.code === EMPTY)
        requested = true
      }
      return false
    }
    if (
      issued.CommonName !== Domain ||
      !(Date.parse(issued.ExpireTime) > Date.now())
    )
      return false
    await client.ModifyHostsCertificate({
      ZoneId,
      Hosts: [Domain],
      Mode: 'eofreecert_manual'
    })
    submitted = true
    console.log('EdgeOne deploy certificate')
    return false
  }
}
