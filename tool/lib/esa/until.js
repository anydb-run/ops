import { setTimeout as sleep } from 'node:timers/promises'

export default async (read, ready, message) => {
  for (let i = 0; i < 16; ++i) {
    if (i) await sleep(2000)
    const value = await read()
    if (ready(value)) return value
  }
  throw new Error(message)
}
