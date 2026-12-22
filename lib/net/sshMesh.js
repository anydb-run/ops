import {
  ET_IP,
  ET_NAME,
  ET_OS,
  ET_OS_WIN_ARM64,
  ET_OS_WIN_X64,
  ET_SSH
} from './easytier.js'

const LONG_NODE_RE = /^([a-z])-[a-z]+-0?(\d+)$/,
  Z_NODE_RE = /^z([a-z]\d+)$/,
  INCLUDE_MESH_RE = /^include\s+(?:~\/\.ssh\/)?mesh\.conf$/i,
  BLOCK_START_RE = /^(host|match)\s+(.+)$/i,
  WILDCARD_RE = /[*?!]/,
  MESH_IP = 1,
  MESH_OS = 2,
  MESH_USER = 4,
  eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n'),
  trimTrailingBlank = (line_li) => {
    let end = line_li.length
    while (end > 0 && line_li[end - 1].trim() === '') end -= 1
    return line_li.slice(0, end)
  },
  trimOuterBlank = (line_li) => {
    let start = 0
    while (start < line_li.length && line_li[start].trim() === '') start += 1
    return trimTrailingBlank(line_li.slice(start))
  },
  isWinOs = (os_kind) =>
    os_kind === ET_OS_WIN_X64 || os_kind === ET_OS_WIN_ARM64

export const MESH_NAME = 0,
  MESH_ALIASES = 3,
  MESH_SSH = 5,
  MESH_MARKER_BEGIN = '# BEGIN anydb-mesh',
  MESH_MARKER_END = '# END anydb-mesh',
  nodeAliasLi = (name) => {
    const alias_set = new Set([name]),
      long_match = LONG_NODE_RE.exec(name)
    if (long_match) {
      alias_set.add(long_match[1] + long_match[2])
    } else {
      const z_match = Z_NODE_RE.exec(name)
      if (z_match) alias_set.add(z_match[1])
    }
    return [...alias_set]
  },
  meshEntryLi = (et_node_li, user_map = new Map()) =>
    et_node_li.map((node) => {
      const name = node[ET_NAME],
        alias_li = nodeAliasLi(name),
        user = user_map.get(name) || 'root'
      return [name, node[ET_IP], node[ET_OS], alias_li, user, node[ET_SSH]]
    }),
  meshAliasSet = (mesh_li) => {
    const out = new Set()
    for (const item of mesh_li) {
      for (const alias of item[MESH_ALIASES]) {
        out.add(alias.toLowerCase())
      }
    }
    return out
  },
  hostsMerge = (existing_text, mesh_li) => {
    const eol = eolOf(existing_text),
      managed_host_set = meshAliasSet(mesh_li),
      managed_ip_set = new Set(mesh_li.map((item) => item[MESH_IP])),
      raw_li = existing_text ? existing_text.split(/\r?\n/) : [],
      kept_li = []

    for (const line of raw_li) {
      const trimmed = line.trim()
      if (trimmed === MESH_MARKER_BEGIN || trimmed === MESH_MARKER_END) continue
      if (trimmed === '' || trimmed.startsWith('#')) {
        kept_li.push(line)
        continue
      }
      const hash_idx = line.indexOf('#'),
        data = (hash_idx >= 0 ? line.slice(0, hash_idx) : line).trim(),
        comment = hash_idx >= 0 ? line.slice(hash_idx) : '',
        tok_li = data.split(/\s+/).filter(Boolean)
      if (tok_li.length < 2) {
        kept_li.push(line)
        continue
      }
      const ip = tok_li[0],
        host_li = tok_li.slice(1),
        rem_li = host_li.filter(
          (host) => !managed_host_set.has(host.toLowerCase())
        )
      if (rem_li.length === host_li.length) {
        kept_li.push(line)
      } else if (rem_li.length === 0) {
        if (!managed_ip_set.has(ip)) continue
      } else {
        kept_li.push(
          ip + ' ' + rem_li.join(' ') + (comment ? ' ' + comment : '')
        )
      }
    }

    const prefix_li = trimTrailingBlank(kept_li),
      block_li = [
        MESH_MARKER_BEGIN,
        ...mesh_li.map(
          (item) => item[MESH_IP] + ' ' + item[MESH_ALIASES].join(' ')
        ),
        MESH_MARKER_END
      ]
    return (
      (prefix_li.length > 0 ? prefix_li.join(eol) + eol + eol : '') +
      block_li.join(eol) +
      eol
    )
  },
  meshSshConfBuild = (mesh_li) => {
    const block_li = ['# Managed by nix/ssh.sync.js - do not edit manually']
    for (const item of mesh_li) {
      const line_li = [
        '',
        'Host ' + item[MESH_ALIASES].join(' '),
        '  HostName ' + item[MESH_IP],
        '  User ' + item[MESH_USER],
        '  IdentityFile ~/.ssh/id_ed25519',
        '  IdentitiesOnly yes',
        '  ProxyJump none',
        '  StrictHostKeyChecking accept-new',
        '  ServerAliveInterval 30',
        '  ServerAliveCountMax 3'
      ]
      if (isWinOs(item[MESH_OS])) {
        line_li.push('  ControlMaster no', '  ControlPath none')
      }
      block_li.push(line_li.join('\n'))
    }
    block_li.push(
      [
        '',
        'Host atomgit.com',
        '  HostName atomgit.com',
        '  User git',
        '  IdentityFile ~/.ssh/id_ed25519',
        '  IdentitiesOnly yes'
      ].join('\n')
    )
    return block_li.join('\n') + '\n'
  },
  sshConfigMerge = (existing_text, managed_alias_set) => {
    const eol = eolOf(existing_text),
      drop_set = new Set([...managed_alias_set, 'atomgit.com']),
      raw_li = existing_text ? existing_text.split(/\r?\n/) : [],
      preamble_li = [],
      section_li = []
    let cur_sec = null

    for (const line of raw_li) {
      const trimmed = line.trim()
      if (INCLUDE_MESH_RE.test(trimmed)) continue
      const match = BLOCK_START_RE.exec(trimmed)
      if (match) {
        if (cur_sec) section_li.push(cur_sec)
        cur_sec = [match[1].toLowerCase(), match[2].trim(), [line]]
      } else if (cur_sec) {
        cur_sec[2].push(line)
      } else {
        preamble_li.push(line)
      }
    }
    if (cur_sec) section_li.push(cur_sec)

    const out_li = ['Include mesh.conf'],
      kept_preamble_li = trimOuterBlank(preamble_li),
      kept_sec_li = section_li.filter(([kind, pattern_str]) => {
        if (kind !== 'host') return true
        const pat_li = pattern_str.split(/\s+/).filter(Boolean)
        if (pat_li.length === 0) return true
        return !pat_li.every(
          (pat) => !WILDCARD_RE.test(pat) && drop_set.has(pat.toLowerCase())
        )
      })

    if (kept_preamble_li.length > 0) {
      out_li.push('', ...kept_preamble_li)
    }
    for (const [, , lines] of kept_sec_li) {
      const clean_li = trimTrailingBlank(lines)
      if (clean_li.length > 0) {
        out_li.push('', ...clean_li)
      }
    }
    return out_li.join(eol) + eol
  }
