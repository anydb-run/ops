import { setTimeout as sleep } from 'node:timers/promises'

export default async (read, ready, message, wait = false) => {
  for (let i = 0; i < (wait ? 41 : 16); ++i) {
    if (i) await sleep(wait ? 15000 : 2000)
    const value = await read()
    if (ready(value)) return value
  }
  throw new Error(message)
}
