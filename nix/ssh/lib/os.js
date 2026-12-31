export const OS_LINUX = 1,
  OS_NIXOS = 2,
  OS_WIN = 3,
  OS_MAC = 4

const OS_LOADER_MAP = new Map([
    [OS_LINUX, () => import('../os/linux.js')],
    [OS_NIXOS, () => import('../os/nixos.js')],
    [OS_WIN, () => import('../os/win.js')],
    [OS_MAC, () => import('../os/mac.js')]
  ]),
  OS_CACHE_MAP = new Map()

export const osFamilyDetect = (uname_s, hosts_is_symlink = false) => {
    if (/^(MINGW|MSYS|CYGWIN)/i.test(uname_s)) return OS_WIN
    if (/^Darwin/i.test(uname_s)) return OS_MAC
    return hosts_is_symlink ? OS_NIXOS : OS_LINUX
  },
  osAdapterLoad = async (os_family) => {
    const cached = OS_CACHE_MAP.get(os_family)
    if (cached) return cached
    const load = OS_LOADER_MAP.get(os_family)
    if (!load) throw new Error('Unsupported OS family: ' + os_family)
    const mod = await load()
    OS_CACHE_MAP.set(os_family, mod)
    return mod
  }
