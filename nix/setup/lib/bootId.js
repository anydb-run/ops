export const BOOT_ID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  bootIdCheck = (id) => {
    if (typeof id !== 'string' || !BOOT_ID.test(id))
      throw new Error('Invalid SSH boot ID')
    return id
  },
  bootGuard = (id) =>
    'boot_id=$(cat /proc/sys/kernel/random/boot_id) || exit 1\n[[ "$boot_id" == "' +
    bootIdCheck(id) +
    '" ]] || exit 1',
  waitCheck = (wait) => {
    if (
      !Number.isInteger(wait) ||
      wait < 1 ||
      !Number.isSafeInteger(wait * 1000)
    )
      throw new Error('Invalid reboot timeout')
  },
  resetBoot = (previous, report, expected) => {
    bootIdCheck(previous)
    const [os, id, ...extra] = report.trim().split('\n')
    if (os !== expected || extra.length || id === previous) return ''
    return bootIdCheck(id)
  }
