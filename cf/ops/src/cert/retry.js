import backoffMin from 'lib/retry/backoffMin.js'
import { MIN_PER_DAY } from 'lib/time/nowMin.js'

// Stop the short retry cycle after six failures. The owner can reconcile tomorrow.
export const exhausted = (retry) => retry >= 5,
  retryAt = (min, retry) =>
    min + (exhausted(retry) ? MIN_PER_DAY : backoffMin(retry))
