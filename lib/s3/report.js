import { duration, estimate, progress, size } from './format.js'
import terminal from './terminal.js'

export const DB = 0,
  S3 = 1,
  BUILD = 2

const LABEL_LI = ['PostgreSQL', 'S3', '构建'],
  SYNC = '同步  ',
  clean = (text) => Bun.stripANSI(text).replace(/\p{Cc}/gu, ' ')

export default (host, cdn, log = console.log, parallel = 48) => {
  const start = performance.now(),
    out = process.stdout,
    tty = log === console.log && out.isTTY && process.env.TERM !== 'dumb',
    stage_map = new Map(),
    render = tty && terminal(out),
    live = () => tty && total && out.columns >= 46 && out.rows >= 8,
    pending_li = []
  let database = false,
    file_count = 0,
    bytes = 0,
    checked = 0,
    planned = 0,
    total = 0,
    sample_time,
    sample_done = 0,
    timer,
    latest,
    last = start,
    retry_count = 0
  const flush = (lines) => {
      if (tty) render(lines, pending_li.splice(0))
    },
    active = (lane, now, width = Infinity) => {
      const state = stage_map.get(lane),
        label = LABEL_LI[lane] + '  '
      if (!state) return label + '就绪'
      const [title, since] = state,
        text = label + title
      if (now == null) return text
      const line = text + '  ' + duration(now - since)
      return Bun.stringWidth(line) > width ? text : line
    },
    draw = () => {
      const now = performance.now(),
        width = live() ? out.columns - 1 : 80,
        line_li = []
      // Once uploads finish, only the current phase has meaningful progress.
      if (total && file_count < planned) {
        const reused = checked - planned,
          done = reused + file_count,
          eta =
            sample_time == null
              ? null
              : estimate(now - sample_time, done - sample_done, total - done)
        line_li.push(
          SYNC + progress(done, total, eta, width - Bun.stringWidth(SYNC)),
          '清单已核对 ' +
            checked +
            '/' +
            total +
            '  复用 ' +
            reused +
            (checked === total ? '  需上传 ' : '  已发现需上传 ') +
            planned,
          ...(database ? [active(DB, now, width)] : []),
          active(S3, now, width),
          '上传 ' +
            file_count +
            ' 个  ' +
            size(bytes) +
            '  并发上限 ' +
            parallel +
            '  重试 ' +
            retry_count +
            '  总耗时 ' +
            duration(now - start)
        )
      } else {
        for (const lane of stage_map.keys())
          line_li.push(active(lane, now, width))
      }
      if (live()) {
        if (latest) line_li.push(latest)
        flush(line_li)
        return
      }
      flush()
      if (now - last >= 10000 && line_li.length) {
        log(line_li.join(' · '))
        last = now
      }
    },
    phase = (lane, title) => {
      if (lane === DB) database = true
      const now = performance.now(),
        old = stage_map.get(lane)
      if (!timer) timer = setInterval(draw, 200).unref()
      if (old && (!live() || now - old[1] >= 1000))
        detail('✓ ' + active(lane, now))
      if (lane === S3) latest = undefined
      if (title) stage_map.set(lane, [title, now])
      else stage_map.delete(lane)
      if (!live()) {
        flush()
        if (title) log('→ ' + active(lane))
      }
    },
    advance = (count, upload_count, length) => {
      checked += count
      planned += upload_count ?? 0
      if (length) {
        total = length
        log(
          '清单共 ' + total + ' 个对象 · 仅上传差异 · S3 并发上限 ' + parallel
        )
      }
    },
    detail = (line) => {
      if (!live()) {
        flush()
        return log(line)
      }
      pending_li.push(line)
    },
    uploaded = (asset, key, length, elapsed = 0) => {
      ++file_count
      if (file_count === 1) {
        // Start after connection setup and prescan, even for a single upload batch.
        sample_time = performance.now()
        sample_done = checked - planned + file_count
      }
      bytes += length
      const line =
        '已上传 ' +
        (asset ? cdn : host) +
        '/' +
        clean(key) +
        '  ' +
        size(length) +
        '  ' +
        duration(elapsed)
      if (live()) latest = line
      else detail(line)
    },
    retry = (key, attempt, delay) => {
      ++retry_count
      detail(
        '第 ' + attempt + ' 次重试  ' + clean(key) + '  等待 ' + duration(delay)
      )
    },
    close = () => {
      clearInterval(timer)
      flush()
      for (const lane of stage_map.keys())
        log('中断  ' + active(lane, performance.now()))
      stage_map.clear()
    },
    finish = (changes) => {
      close()
      if (total)
        log(
          '清单核对完成 100% · 共 ' +
            total +
            ' 个对象，复用 ' +
            (checked - planned) +
            ' 个'
        )
      const status =
          changes === null
            ? '内容未变，后台刷新或回读尚未完成'
            : changes || file_count
              ? '发布完成'
              : '内容未变',
        mb = bytes && bytes < 5000 ? '<0.01' : (bytes / 1e6).toFixed(2)
      log(
        host +
          ' ' +
          status +
          ' · 上传 ' +
          file_count +
          ' 个文件，共 ' +
          mb +
          ' MB · 耗时 ' +
          duration(performance.now() - start)
      )
    }
  return [uploaded, finish, [phase, advance, retry], close]
}
