export const SOFT_EASYTIER = 1,
  SOFT_MISE = 2,
  SOFT_RUST = 3,
  SOFT_FISH = 4,
  SOFT_NVIM = 5,
  SOFT_STATIME = 6,
  SOFT_ZRAM = 7,
  SOFT_ANYDB_COMPACT = 8,
  SOFT_ANYDB_SRV = 9,
  SOFT_ANYDB_MAIL = 14,
  SOFT_JCODE = 10,
  SOFT_CLAUDE = 11,
  SOFT_FLAT = 12,
  SOFT_PURGE = 13,
  SOFT_BASE_LI = [
    SOFT_EASYTIER,
    SOFT_MISE,
    SOFT_RUST,
    SOFT_FISH,
    SOFT_NVIM,
    SOFT_STATIME,
    SOFT_ZRAM,
    SOFT_JCODE
  ],
  softNameLi = (id_li) => {
    const seen = new Set(),
      out_li = []
    id_li.forEach((id) => {
      const name = SOFT_NAME_MAP.get(id)
      if (!name) throw new Error('Unknown soft id: ' + id)
      if (!seen.has(name)) {
        seen.add(name)
        out_li.push(name)
      }
    })
    return out_li
  }

const SOFT_NAME_MAP = new Map([
  [SOFT_EASYTIER, 'easytier'],
  [SOFT_MISE, 'mise'],
  [SOFT_RUST, 'rust'],
  [SOFT_FISH, 'fish'],
  [SOFT_NVIM, 'nvim'],
  [SOFT_STATIME, 'statime'],
  [SOFT_ZRAM, 'zram'],
  [SOFT_JCODE, 'jcode'],
  [SOFT_CLAUDE, 'claude'],
  [SOFT_FLAT, 'flat'],
  [SOFT_PURGE, 'purge'],
  [SOFT_ANYDB_COMPACT, 'anydb/compact'],
  [SOFT_ANYDB_SRV, 'anydb/srv'],
  [SOFT_ANYDB_MAIL, 'anydb/mail']
])
