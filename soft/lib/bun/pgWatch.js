import pgWait from './pgWait.js'

export const subscribed = async (db, channel, wake, run) => {
  const subscription = await pgWait(db.listen(channel, wake, wake))
  try {
    await run()
  } finally {
    await pgWait(subscription.unlisten())
  }
}

// A notification is a hint. Recheck on startup, reconnect and timeout.
// Multiple hints during a scan collapse into one additional scan.
export default async (db, channel, scan, signal) => {
  if (signal.aborted) return
  let pending = false,
    resume
  const wake = () => {
      pending = true
      resume?.()
    },
    poll = async () => {
      while (!signal.aborted) {
        pending = false
        const delay = await scan(wake)
        if (signal.aborted || pending) continue
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, delay)
          resume = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        resume = undefined
      }
    }
  signal.addEventListener('abort', wake)
  try {
    await subscribed(db, channel, wake, poll)
  } finally {
    signal.removeEventListener('abort', wake)
  }
}
