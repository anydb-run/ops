export const MIN_PER_DAY = 1440

export default (now_ms = Date.now()) => Math.floor(now_ms / 60000)
