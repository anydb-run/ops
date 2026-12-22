import { describe, expect, test } from 'bun:test'
import {
  GROUP_REC_LI,
  GROUP_SKIP_LI,
  REC_NAME,
  REC_TTL,
  REC_TYPE,
  REC_VALUE_LI,
  SKIP_APEX_NS_SOA,
  SKIP_DISABLED,
  SKIP_NON_DEFAULT_LINE,
  SKIP_REASON,
  SKIP_UNSUPPORTED_TYPE,
  aliyunRecordGroup,
  domainClean,
  dotEnsure,
  dotTrim,
  fqdnMake,
  nsLiClean,
  nsLiSame,
  recKey,
  strLiSame,
  txtFormat,
  valueFormat
} from 'lib/dns/record.js'

describe('shared string and list helpers', () => {
  test('dotTrim and nsLiClean normalize trailing dots and blanks', () => {
    expect(dotTrim('  ns1.example.com.. ')).toBe('ns1.example.com')
    expect(dotTrim(null)).toBe('')
    expect(nsLiClean([' ns1.a.com. ', '', 'ns2.a.com..'])).toEqual([
      'ns1.a.com',
      'ns2.a.com'
    ])
  })

  test('recKey lowercases fqdn and uppercases type', () => {
    expect(recKey('WWW.AnyDB.Run.', 'cname')).toBe('www.anydb.run.\0CNAME')
  })

  test('strLiSame compares arrays independent of order without mutating', () => {
    const a_li = ['b', 'a'],
      b_li = ['a', 'b']
    expect(strLiSame(a_li, b_li)).toBe(true)
    expect(a_li).toEqual(['b', 'a'])
    expect(strLiSame(['a'], ['a', 'b'])).toBe(false)
    expect(strLiSame(['a', 'c'], ['a', 'b'])).toBe(false)
  })
})

describe('domain and fqdn helpers', () => {
  test('domainClean strips whitespace, case, and trailing dots', () => {
    expect(domainClean('  AnyDB.Run. ')).toBe('anydb.run')
    expect(domainClean('example.com..')).toBe('example.com')
  })

  test('fqdnMake handles apex and subdomains', () => {
    expect(fqdnMake('@', 'anydb.run')).toBe('anydb.run.')
    expect(fqdnMake('', 'anydb.run')).toBe('anydb.run.')
    expect(fqdnMake('www', 'anydb.run')).toBe('www.anydb.run.')
    expect(fqdnMake('*', 'anydb.run.')).toBe('*.anydb.run.')
  })

  test('dotEnsure appends trailing dot once', () => {
    expect(dotEnsure('a.example.com')).toBe('a.example.com.')
    expect(dotEnsure('a.example.com.')).toBe('a.example.com.')
    expect(dotEnsure('.')).toBe('.')
  })
})

describe('txtFormat and valueFormat', () => {
  test('txtFormat quotes plain strings and keeps quoted strings', () => {
    expect(txtFormat('v=spf1 include:spf.example.com ~all')).toBe(
      '"v=spf1 include:spf.example.com ~all"'
    )
    expect(txtFormat('"already-quoted"')).toBe('"already-quoted"')
    expect(txtFormat('"part1" "part2"')).toBe('"part1" "part2"')
  })

  test('txtFormat splits strings longer than 255 characters', () => {
    const long_val = 'a'.repeat(300),
      expected = '"' + 'a'.repeat(255) + '" "' + 'a'.repeat(45) + '"'
    expect(txtFormat(long_val)).toBe(expected)
    expect(txtFormat('"' + long_val + '"')).toBe(expected)
  })

  test('valueFormat formats each DNS record type', () => {
    expect(valueFormat('A', '1.2.3.4')).toBe('1.2.3.4')
    expect(valueFormat('AAAA', '2001:db8::1')).toBe('2001:db8::1')
    expect(valueFormat('CNAME', 'cdn.example.com')).toBe('cdn.example.com.')
    expect(valueFormat('NS', 'ns1.example.com.')).toBe('ns1.example.com.')
    expect(valueFormat('MX', 'mail.example.com', 10)).toBe(
      '10 mail.example.com.'
    )
    expect(valueFormat('MX', '20 mail2.example.com', '')).toBe(
      '20 mail2.example.com.'
    )
    expect(valueFormat('SRV', '5 443 target.example.com', 10)).toBe(
      '10 5 443 target.example.com.'
    )
    expect(valueFormat('SRV', '10 5 443 target.example.com.', null)).toBe(
      '10 5 443 target.example.com.'
    )
    expect(valueFormat('CAA', '0 issue "letsencrypt.org"')).toBe(
      '0 issue "letsencrypt.org"'
    )
  })
})

describe('nsLiSame', () => {
  test('ignores order, case, and trailing dots', () => {
    expect(
      nsLiSame(['NS1.HW.COM.', 'ns2.hw.com'], ['ns2.hw.com.', 'ns1.hw.com'])
    ).toBe(true)
    expect(nsLiSame(['ns1.hw.com'], ['ns1.hw.com', 'ns2.hw.com'])).toBe(false)
    expect(
      nsLiSame(['ns1.a.com', 'ns2.a.com'], ['ns1.b.com', 'ns2.b.com'])
    ).toBe(false)
  })
})

describe('aliyunRecordGroup', () => {
  test('groups compatible records and skips unsupported entries', () => {
    const raw_li = [
        ['@', 'A', '1.1.1.1', 600, null, 'default', 'ENABLE'],
        ['@', 'A', '2.2.2.2', 300, null, 'default', 'ENABLE'],
        ['@', 'A', '1.1.1.1', 600, null, 'default', 'ENABLE'],
        ['@', 'TXT', 'hello', 600, null, 'default', 'ENABLE'],
        ['@', 'MX', 'mail.anydb.run', 600, 10, 'default', 'ENABLE'],
        ['@', 'NS', 'dns1.hichina.com', 86400, null, 'default', 'ENABLE'],
        ['@', 'SOA', 'dns1.hichina.com', 86400, null, 'default', 'ENABLE'],
        ['sub', 'NS', 'ns1.other.com', 600, null, 'default', 'ENABLE'],
        ['off', 'A', '3.3.3.3', 600, null, 'default', 'DISABLE'],
        [
          'redir',
          'REDIRECT_URL',
          'https://example.com',
          600,
          null,
          'default',
          'ENABLE'
        ],
        ['www', 'A', '4.4.4.4', 600, null, 'oversea', 'ENABLE']
      ],
      result = aliyunRecordGroup(raw_li, 'anydb.run'),
      rec_li = result[GROUP_REC_LI],
      skip_li = result[GROUP_SKIP_LI]
    expect(rec_li.length).toBe(4)
    expect(rec_li[0][REC_NAME]).toBe('anydb.run.')
    expect(rec_li[0][REC_TYPE]).toBe('A')
    expect(rec_li[0][REC_TTL]).toBe(300)
    expect(rec_li[0][REC_VALUE_LI]).toEqual(['1.1.1.1', '2.2.2.2'])
    expect(rec_li[1][REC_TYPE]).toBe('TXT')
    expect(rec_li[1][REC_VALUE_LI]).toEqual(['"hello"'])
    expect(rec_li[2][REC_TYPE]).toBe('MX')
    expect(rec_li[2][REC_VALUE_LI]).toEqual(['10 mail.anydb.run.'])
    expect(rec_li[3][REC_NAME]).toBe('sub.anydb.run.')
    expect(rec_li[3][REC_TYPE]).toBe('NS')
    expect(rec_li[3][REC_VALUE_LI]).toEqual(['ns1.other.com.'])
    expect(skip_li.map((item) => item[SKIP_REASON])).toEqual([
      SKIP_APEX_NS_SOA,
      SKIP_APEX_NS_SOA,
      SKIP_DISABLED,
      SKIP_UNSUPPORTED_TYPE,
      SKIP_NON_DEFAULT_LINE
    ])
  })
})
