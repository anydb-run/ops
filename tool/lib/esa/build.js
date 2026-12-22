import { resolve } from 'node:path'

export default async (entry, domain) => {
  const {
    outputs: [script]
  } = await Bun.build({
    entrypoints: [resolve(import.meta.dirname, '../../../esa', entry)],
    target: 'browser',
    format: 'esm',
    define: { APEX: JSON.stringify(domain) },
    minify: true
  })
  return script.text()
}
