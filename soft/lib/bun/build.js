export default async (name) => {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw Error('Invalid service name')
  const result = await Bun.build({
    entrypoints: [import.meta.dirname + '/../../' + name + '/index.js'],
    target: 'bun',
    format: 'esm',
    minify: true,
    splitting: false,
    sourcemap: 'none',
    metafile: true
  })
  if (
    !result.success ||
    result.outputs.length !== 1 ||
    Object.keys(result.metafile.inputs).some(
      (path) =>
        /(^|\/)conf\//.test(path) &&
        !/(^|\/)conf\/(cloud\/huawei\/dns|site\/_)\.js$/.test(path)
    )
  )
    throw Error('Expected one Bun bundle without private configuration')
  return result.outputs[0]
}
