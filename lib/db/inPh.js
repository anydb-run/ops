export default (count, start_idx = 1) => {
  const ph_li = []
  for (let i = 0; i < count; ++i) {
    ph_li.push('$' + (start_idx + i))
  }
  return ph_li.join(', ')
}
