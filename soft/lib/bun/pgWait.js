// Bound client-side waits too. A silent network can hide a server-side timeout.
// A timeout is fatal to this service instance. Closing SQL releases the connection.
const WAIT_MS = 25000
export default async (pending) => {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new DOMException('Database timeout', 'TimeoutError')),
      WAIT_MS
    )
  })
  try {
    return await Promise.race([pending, limit])
  } finally {
    clearTimeout(timer)
  }
}
