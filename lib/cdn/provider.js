// sync({domain, min, crt?, key?, domains?, previous?, last?}) returns [counts, remote?].
// counts = [bound, unbound, skipped]. Managed issuers also report remote certificate state.
export const CDN_SYNC = 0,
  CDN_CLEAN = 1
export default (sync, clean) => [sync, clean]
