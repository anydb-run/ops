export const ARCH_X64 = 1,
  ARCH_ARM64 = 2,
  VIRT_KVM = 1,
  HOST_NAME = 0,
  HOST_IPV4 = 1,
  HOST_IPV4_PREFIX = 2,
  HOST_IPV4_GW = 3,
  HOST_IPV6 = 4,
  HOST_IPV6_PREFIX = 5,
  HOST_IPV6_GW = 6,
  HOST_ARCH = 7,
  HOST_VIRT = 8,
  HOST_PORT = 9

const hostFlat = (tree_li) => {
  const out_li = []
  tree_li.forEach(([hw, v4_prefix, v6_prefix, v6_gw, gw_li]) => {
    const [arch, virt] = hw
    gw_li.forEach(([v4_gw, item_li]) => {
      item_li.forEach(([name, ipv4, ipv6 = '', port = 22]) => {
        out_li.push([
          name,
          ipv4,
          v4_prefix,
          v4_gw,
          ipv6,
          v6_prefix,
          v6_gw,
          arch,
          virt,
          port
        ])
      })
    })
  })
  return out_li
}

export default hostFlat
