const HOUR_MS = 3600000

// A stop signal prevents new claims. Never use it to cancel a receipt in flight.
export default async (run, lifetime_ms = HOUR_MS) => {
  const stop = new AbortController(),
    finish = () => stop.abort(),
    timer = setTimeout(finish, lifetime_ms)
  process.once('SIGTERM', finish)
  process.once('SIGINT', finish)
  try {
    await run(stop.signal)
  } finally {
    clearTimeout(timer)
    process.off('SIGTERM', finish)
    process.off('SIGINT', finish)
  }
}
