// Both edge runtimes accept a single JavaScript file. Never write a bundle to disk.
export default async (entry, format, define) => {
  const { outputs } = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format,
    define,
    minify: true
  })
  if (outputs.length !== 1 || outputs[0].kind !== 'entry-point')
    throw Error('Expected one edge script')
  return outputs[0].text()
}
