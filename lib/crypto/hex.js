export default (bytes) => {
  let out = ''
  for (let i = 0; i < bytes.length; ++i) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}
