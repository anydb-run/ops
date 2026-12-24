import { duration, progress, size } from './format.js'

export const DB = 0,
  S3 = 1,
  BUILD = 2

const LABEL_LI = ['PostgreSQL', 'S3', '构建'],
  clean = (text) => Bun.stripANSI(text).replace(/\p{Cc}/gu, ' '),
  fit = (line, width) => {
    if (Bun.stringWidth(line) <= width) return line
    let value = ''
    for (const ch of line) {
      if (Bun.stringWidth(value + ch) >= width) break
      value += ch
    }
    return value + '…'
  }

export default (host, cdn, log = console.log, parallel = 48) => {
  const start = performance.now(),
    out = process.stdout,
    tty = log === console.log && out.isTTY && process.env.TERM !== 'dumb',
    stage_map = new Map(),
    live = () => tty && total && out.columns >= 46 && out.rows >= 8,
    pending_li = []
  let file_count = 0,
    bytes = 0,
    checked = 0,
    planned = 0,
    restored = 0,
    total = 0,
    sample_time = 0,
    sample_done = 0,
    timer,
    height = 0,
    last = start,
    retry_count = 0
  const clear = () => {
      if (height) out.write('\x1b[' + height + 'A\r\x1b[J')
      height = 0
      if (pending_li.length) log(pending_li.splice(0).join('\n'))
    },
    active = (lane, now) => {
      const state = stage_map.get(lane)
      return (
        LABEL_LI[lane] +
        '  ' +
        (state ? state[0] + '  ' + duration(now - state[1]) : '就绪')
      )
    },
    draw = () => {
      const now = performance.now(),
        width = Math.max(1, (out.columns || 80) - 1),
        line_li = []
      if (total) {
        const reused = checked - planned,
          done = reused + file_count,
          eta =
            sample_time && sample_done < done && now - sample_time >= 1000
              ? ((now - sample_time) * (total - done)) / (done - sample_done)
              : null
        line_li.push(
          '整体  ' + progress(done, total, eta, width),
          '清单已核对 ' +
            checked +
            '/' +
            total +
            '  复用 ' +
            reused +
            (checked === total ? '  需上传 ' : '  已发现需上传 ') +
            planned,
          active(DB, now),
          active(S3, now),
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
        for (const lane of stage_map.keys()) line_li.push(active(lane, now))
      }
      if (!live()) {
        clear()
        if (now - last >= 10000 && line_li.length) {
          log(line_li.join(' · '))
          last = now
        }
        return
      }
      clear()
      out.write(line_li.map((line) => fit(line, width)).join('\n') + '\n')
      height = line_li.length
    },
    phase = (lane, title) => {
      const now = performance.now(),
        old = stage_map.get(lane)
      if (!timer) timer = setInterval(draw, 200).unref()
      if (title) stage_map.set(lane, [title, now])
      else stage_map.delete(lane)
      if (live()) {
        if (old && now - old[1] >= 1000)
          detail(
            '✓ ' +
              LABEL_LI[lane] +
              '  ' +
              old[0] +
              '  ' +
              duration(now - old[1])
          )
        return
      }
      clear()
      if (old)
        log(
          '✓ ' + LABEL_LI[lane] + '  ' + old[0] + '  ' + duration(now - old[1])
        )
      if (title) log('→ ' + LABEL_LI[lane] + '  ' + title)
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
        clear()
        return log(line)
      }
      pending_li.push(line)
      if (pending_li.length >= 64) draw()
    },
    uploaded = (asset, key, length, elapsed = 0) => {
      ++file_count
      if (file_count === 1) {
        // Start after connection setup and prescan, even for a single upload batch.
        sample_time = performance.now()
        sample_done = checked - planned + file_count
      }
      bytes += length
      detail(
        '已上传 ' +
          (asset ? cdn : host) +
          '/' +
          clean(key) +
          '  ' +
          size(length) +
          '  ' +
          duration(elapsed)
      )
    },
    recovered = (asset, key) => {
      --planned
      ++restored
      detail('续传跳过 ' + (asset ? cdn : host) + '/' + clean(key))
    },
    retry = (key, attempt, delay) => {
      ++retry_count
      detail(
        '第 ' + attempt + ' 次重试  ' + clean(key) + '  等待 ' + duration(delay)
      )
    },
    close = () => {
      clearInterval(timer)
      clear()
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
            ' 个' +
            (restored ? '，其中补记回执 ' + restored + ' 个' : '')
        )
      const status =
          changes === null
            ? '内容未变，缓存刷新待完成'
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
  return [uploaded, finish, [phase, advance, retry, recovered], close]
}
