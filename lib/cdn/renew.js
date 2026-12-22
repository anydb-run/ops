import { MIN_PER_DAY } from 'lib/time/nowMin.js'

// Round the window up so minute precision cannot delay a renewal.
export const renewAt = (start, expiry) => {
  const lead = Math.ceil((expiry - start) / 10)
  return expiry - Math.min(10 * MIN_PER_DAY, Math.max(MIN_PER_DAY, lead))
}
