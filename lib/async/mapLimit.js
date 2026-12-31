// Keep result order, stop taking work on error and drain every in-flight callback.
export default async (item_li, width, work) => {
  if (!Number.isSafeInteger(width) || width < 1)
    throw RangeError('Invalid concurrency')
  const result_li = []
  let next = 0,
    failed = false,
    cause
  const worker = async () => {
    while (!failed && next < item_li.length) {
      const index = next
      ++next
      try {
        result_li[index] = await work(item_li[index])
      } catch (err) {
        if (!failed) cause = err
        failed = true
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(width, item_li.length) }, worker)
  )
  if (failed) throw cause
  return result_li
}
