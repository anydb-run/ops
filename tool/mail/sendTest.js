#!/usr/bin/env bun
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readFile } from 'node:fs/promises'
import net from 'node:net'
import tls from 'node:tls'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
  HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i,
  // Reject CR, LF, NUL and all ASCII C0/DEL control bytes in protocol inputs.
  hasCtlChar = (str) => {
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      if (code <= 0x1f || code === 0x7f) return true
    }
    return false
  },
  CRED_MODE = 0o600,
  MAX_LINE_BUF_BYTES = 64 * 1024,
  MAX_REPLY_LINES = 256,
  SMTP_REPLY_LINE_RE = /^\d{3}(?:[ -]|$)/,
  VALUE_FLAG_SET = new Set([
    '--cred',
    '--host',
    '--port',
    '--mode',
    '--from',
    '--ehlo-host',
    '--timeout-ms',
    '--to',
    '--to-file',
    '--to-conf',
    '--subject',
    '--body'
  ]),
  hasCredFlag = (args) => {
    if (!Array.isArray(args)) return false
    for (let i = 0; i < args.length; i++) {
      const arg = String(args[i])
      if (arg === '--') return false
      if (arg === '--cred' || arg.startsWith('--cred=')) return true
      if (VALUE_FLAG_SET.has(arg)) i++
    }
    return false
  },
  assertNoCtl = (val, label) => {
    const str = String(val ?? '')
    if (hasCtlChar(str)) {
      throw new Error('Control character rejected in ' + label)
    }
    return str
  }

export const validateDomainHost = (raw, label = 'host') => {
    if (typeof raw !== 'string') {
      throw new Error('Invalid ' + label + ': expected string')
    }
    assertNoCtl(raw, label)
    if (raw !== raw.trim() || /\s/.test(raw) || !raw) {
      throw new Error('Invalid ' + label + ': empty or contains whitespace')
    }
    const host = raw.toLowerCase()
    if (host.length > 253 || host.startsWith('.') || host.endsWith('.')) {
      throw new Error('Invalid ' + label + ': ' + raw)
    }
    const label_li = host.split('.')
    for (const part of label_li) {
      if (!HOST_LABEL_RE.test(part)) {
        throw new Error('Invalid ' + label + ': ' + raw)
      }
    }
    return host
  },
  validateSmtpHost = (raw, label = 'host') => {
    if (typeof raw !== 'string') {
      throw new Error('Invalid ' + label + ': expected string')
    }
    assertNoCtl(raw, label)
    if (raw !== raw.trim() || /\s/.test(raw) || !raw) {
      throw new Error('Invalid ' + label + ': empty or contains whitespace')
    }
    if (net.isIP(raw) !== 0) return raw
    return validateDomainHost(raw, label)
  },
  validateEmail = (raw, label = 'email') => {
    const shown = () => maskRecipient(raw)
    if (typeof raw !== 'string') {
      throw new Error('Invalid ' + label + ': expected string')
    }
    assertNoCtl(raw, label)
    if (raw !== raw.trim() || /\s/.test(raw) || !raw) {
      throw new Error('Invalid ' + label + ': whitespace rejected')
    }
    const addr = raw.toLowerCase()
    if (addr.length > 254 || !EMAIL_RE.test(addr)) {
      throw new Error('Invalid ' + label + ': ' + shown())
    }
    const at = addr.indexOf('@'),
      local = addr.slice(0, at),
      domain = addr.slice(at + 1)
    if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
      throw new Error('Invalid ' + label + ': ' + shown())
    }
    validateDomainHost(domain, label + ' domain')
    return addr
  },
  validateToConf = (raw) => {
    if (typeof raw !== 'string' || !raw) {
      throw new Error('Invalid --to-conf path')
    }
    assertNoCtl(raw, 'to-conf')
    if (
      raw.includes('\\') ||
      raw.startsWith('/') ||
      raw.includes('..') ||
      /%2e/i.test(raw)
    ) {
      throw new Error('Unsafe --to-conf path rejected: ' + raw)
    }
    const seg_li = raw.split('/')
    for (const seg of seg_li) {
      if (!seg || seg === '.' || seg === '..' || !/^[a-z0-9._-]+$/i.test(seg)) {
        throw new Error('Unsafe --to-conf path rejected: ' + raw)
      }
    }
    return raw
  },
  maskRecipient = (email) => {
    const norm = String(email ?? '')
        .trim()
        .toLowerCase(),
      hash8 = createHash('sha256').update(norm).digest('hex').slice(0, 8),
      at = norm.indexOf('@'),
      domain = at >= 0 ? norm.slice(at + 1) || 'invalid' : 'invalid'
    return domain + '#' + hash8
  },
  dotStuff = (body) =>
    String(body ?? '')
      .replace(/\r\n|\r|\n/g, '\r\n')
      .replace(/(^|\r\n)\./g, '$1..'),
  readCredSafe = async (credPath) => {
    const st = await lstat(credPath)
    if (st.isSymbolicLink()) {
      throw new Error('Refusing symlink SMTP cred file: ' + credPath)
    }
    if (!st.isFile()) {
      throw new Error('Refusing non-regular SMTP cred file: ' + credPath)
    }
    const mode = st.mode & 0o777
    if (mode !== CRED_MODE) {
      throw new Error(
        'Refusing SMTP cred file with mode 0' +
          mode.toString(8) +
          ' (expected 0600): ' +
          credPath
      )
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      fh = await open(credPath, flags)
    try {
      const fdStat = await fh.stat()
      if ((fdStat.mode & 0o777) !== CRED_MODE || !fdStat.isFile()) {
        throw new Error(
          'SMTP cred file mode changed during open (expected 0600): ' + credPath
        )
      }
      return credNtParse(await fh.readFile('utf8'))
    } finally {
      await fh.close()
    }
  }

const redactSensitiveInText = (text, email_li, secret_li) => {
    let clean = String(text ?? '').replace(/[\r\n]+/g, ' | ')
    for (const email of email_li ?? []) {
      if (!email) continue
      const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      clean = clean.replace(new RegExp(escaped, 'gi'), maskRecipient(email))
    }
    clean = clean.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, (email) =>
      maskRecipient(email)
    )
    for (const secret of secret_li ?? []) {
      if (!secret) continue
      clean = clean.split(String(secret)).join('[redacted]')
    }
    return clean
  },
  headerEncode = (text) => {
    const clean = assertNoCtl(text, 'header')
    for (let i = 0; i < clean.length; i++) {
      const code = clean.charCodeAt(i)
      if (code < 0x20 || code > 0x7e) {
        return (
          '=?UTF-8?B?' + Buffer.from(clean, 'utf8').toString('base64') + '?='
        )
      }
    }
    return clean
  },
  createLineReader = (sock) => {
    let buf = '',
      waiter = null,
      ended = false,
      last_err = null
    const flush = () => {
        if (!waiter) return
        const idx = buf.indexOf('\r\n')
        if (idx !== -1) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const w = waiter
          waiter = null
          w.resolve(line)
        } else if (ended) {
          const w = waiter
          waiter = null
          w.reject(last_err || new Error('SMTP connection closed'))
        }
      },
      onData = (chunk) => {
        if (ended) return
        const next = buf + chunk.toString('utf8')
        if (Buffer.byteLength(next, 'utf8') > MAX_LINE_BUF_BYTES) {
          const err = new Error(
            'SMTP reply buffer exceeded ' + MAX_LINE_BUF_BYTES + ' bytes'
          )
          buf = ''
          ended = true
          last_err = err
          sock.destroy(err)
          flush()
          return
        }
        buf = next
        flush()
      },
      onErr = (err) => {
        ended = true
        last_err = err
        flush()
      },
      onClose = () => {
        ended = true
        flush()
      }
    sock.on('data', onData)
    sock.on('error', onErr)
    sock.on('close', onClose)
    return {
      detach: () => {
        sock.off('data', onData)
        sock.off('error', onErr)
        sock.off('close', onClose)
      },
      readReply: async () => {
        const line_li = []
        let expected_code = ''
        while (true) {
          const line = await new Promise((resolve, reject) => {
            waiter = { resolve, reject }
            flush()
          })
          if (!SMTP_REPLY_LINE_RE.test(line)) {
            throw new Error('Malformed SMTP reply line: ' + line.slice(0, 80))
          }
          const line_code = line.slice(0, 3)
          if (!expected_code) {
            expected_code = line_code
          } else if (line_code !== expected_code) {
            throw new Error(
              'Inconsistent SMTP multiline reply code: expected ' +
                expected_code +
                ', got ' +
                line_code
            )
          }
          line_li.push(line)
          if (line_li.length > MAX_REPLY_LINES) {
            throw new Error('SMTP reply exceeded ' + MAX_REPLY_LINES + ' lines')
          }
          if (line.length >= 4 && line[3] === ' ') break
          if (line.length === 3) break
        }
        return { code: Number(expected_code), text: line_li.join('\n') }
      }
    }
  },
  cmd = async (sock, reader, line, expect_li) => {
    assertNoCtl(line, 'SMTP command')
    sock.write(line + '\r\n')
    const reply = await reader.readReply()
    if (!expect_li.includes(reply.code)) {
      throw new Error(
        'SMTP unexpected reply for ' +
          line.split(' ')[0] +
          ': ' +
          reply.code +
          ' ' +
          reply.text.slice(0, 200)
      )
    }
    return reply
  },
  bindTimeoutAndWait = async (sock, readyEvent, timeout_ms, label) => {
    const onTimeout = () => {
      sock.destroy(new Error(label + ' timeout after ' + timeout_ms + 'ms'))
    }
    sock.setTimeout(timeout_ms, onTimeout)
    let timer = null
    try {
      await new Promise((resolve, reject) => {
        let done = false
        const cleanup = () => {
            sock.off(readyEvent, onReady)
            sock.off('error', onErr)
            sock.off('close', onClose)
          },
          finish = (fn, val) => {
            if (done) return
            done = true
            cleanup()
            fn(val)
          },
          onReady = () => finish(resolve),
          onErr = (err) => finish(reject, err),
          onClose = () =>
            finish(reject, new Error(label + ' connection closed')),
          onHandshakeTimeout = () => {
            const err = new Error(label + ' timeout after ' + timeout_ms + 'ms')
            sock.destroy(err)
            finish(reject, err)
          }
        timer = setTimeout(onHandshakeTimeout, timeout_ms)
        if (typeof timer.unref === 'function') timer.unref()
        sock.once(readyEvent, onReady)
        sock.once('error', onErr)
        sock.once('close', onClose)
      })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

export const credNtParse = (raw) => {
    const out = {}
    for (const line of String(raw ?? '').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const idx = trimmed.indexOf(':')
      if (idx <= 0) continue
      out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim()
    }
    return out
  },
  recipientListParse = (raw_li) => {
    const out = [],
      seen = new Set()
    for (const raw of raw_li ?? []) {
      const text = String(raw ?? '')
      if (text.includes('\0')) {
        throw new Error('Invalid recipient: NUL byte rejected')
      }
      for (const part of text.split(/[\s,;]+/)) {
        const trimmed = part.trim()
        if (!trimmed) continue
        const addr = validateEmail(trimmed, 'recipient')
        if (seen.has(addr)) continue
        seen.add(addr)
        out.push(addr)
      }
    }
    return out
  },
  mimeBuild = (from, to, subject, body, msg_id = '', now = new Date()) => {
    const cleanFrom = validateEmail(from, 'from'),
      cleanTo = validateEmail(to, 'to'),
      domain = cleanFrom.split('@')[1] || 'anydb.run',
      id = msg_id
        ? assertNoCtl(msg_id, 'message-id')
        : '<' + randomUUID() + '@' + domain + '>'
    return [
      'From: ' + cleanFrom,
      'To: ' + cleanTo,
      'Subject: ' + headerEncode(subject),
      'Date: ' + now.toUTCString(),
      'Message-ID: ' + id,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuff(body)
    ].join('\r\n')
  },
  smtpSendOne = async (cfg, to, subject, body) => {
    const { mode, pass, timeout_ms = 20000 } = cfg,
      host = validateSmtpHost(cfg.host, 'host'),
      from = validateEmail(cfg.from, 'from'),
      user = validateEmail(cfg.user, 'user'),
      cleanTo = validateEmail(to, 'to'),
      ehlo_host = validateDomainHost(
        cfg.ehlo_host ?? from.split('@')[1],
        'ehlo_host'
      ),
      port = Number(cfg.port),
      t0 = Date.now()
    if (mode !== 'tls' && mode !== 'starttls') {
      throw new Error('Invalid SMTP TLS mode: ' + String(mode))
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid SMTP port: ' + cfg.port)
    }
    if (!Number.isFinite(timeout_ms) || timeout_ms <= 0) {
      throw new Error('Invalid timeout_ms: ' + timeout_ms)
    }
    assertNoCtl(pass, 'password')
    if (!pass) throw new Error('Missing SMTP password')
    assertNoCtl(subject, 'subject')

    const tlsOpts = net.isIP(host) === 0 ? { servername: host } : {}
    let sock =
        mode === 'tls'
          ? tls.connect({
              host,
              port,
              ...tlsOpts,
              rejectUnauthorized: true
            })
          : net.connect({ host, port }),
      reader = null
    try {
      await bindTimeoutAndWait(
        sock,
        mode === 'tls' ? 'secureConnect' : 'connect',
        timeout_ms,
        'SMTP connect'
      )
      reader = createLineReader(sock)
      const greet = await reader.readReply()
      if (greet.code !== 220) {
        throw new Error('SMTP greeting failed: ' + greet.code)
      }
      await cmd(sock, reader, 'EHLO ' + ehlo_host, [250])
      if (mode === 'starttls') {
        await cmd(sock, reader, 'STARTTLS', [220])
        reader.detach()
        reader = null
        // Clear pre-upgrade idle timer before wrapping the socket in TLS.
        sock.setTimeout(0)
        sock.removeAllListeners('timeout')
        sock = tls.connect({
          socket: sock,
          ...tlsOpts,
          rejectUnauthorized: true
        })
        // Re-bind socket timeout directly onto the new TLSSocket for handshake and session reads.
        await bindTimeoutAndWait(
          sock,
          'secureConnect',
          timeout_ms,
          'SMTP STARTTLS'
        )
        reader = createLineReader(sock)
        await cmd(sock, reader, 'EHLO ' + ehlo_host, [250])
      }
      const auth_b64 = Buffer.from('\0' + user + '\0' + pass, 'utf8').toString(
        'base64'
      )
      try {
        await cmd(sock, reader, 'AUTH PLAIN ' + auth_b64, [235])
      } catch (err) {
        const msg = String(err?.message ?? err)
          .split(auth_b64)
          .join('[redacted]')
          .split(pass)
          .join('[redacted]')
        throw new Error(msg)
      }
      await cmd(sock, reader, 'MAIL FROM:<' + from + '>', [250])
      await cmd(sock, reader, 'RCPT TO:<' + cleanTo + '>', [250, 251])
      await cmd(sock, reader, 'DATA', [354])
      const msg_id = '<' + randomUUID() + '@' + ehlo_host + '>',
        raw = mimeBuild(from, cleanTo, subject, body, msg_id)
      sock.write(raw + '\r\n.\r\n')
      const reply = await reader.readReply()
      if (reply.code !== 250) {
        throw new Error('DATA rejected: ' + reply.code + ' ' + reply.text)
      }
      try {
        await cmd(sock, reader, 'QUIT', [221, 250])
      } catch {
        // Ignore late close after accepted 250 OK.
      }
      return {
        ok: true,
        to: cleanTo,
        msg_id,
        ms: Date.now() - t0,
        detail: reply.text
      }
    } finally {
      if (reader) reader.detach()
      sock.destroy()
    }
  }

export const runSendCli = async (args, deps = {}) => {
  const {
      sendOne = smtpSendOne,
      log = console.log,
      readCred = readCredSafe,
      readToFile = (path) => readFile(path, 'utf8'),
      importToConf = (confPath) => import('conf/' + confPath),
      env = process.env
    } = deps,
    argv = yargs(args)
      .usage('Usage: $0 --to a@b,c@d [options]')
      .option('cred', {
        describe: 'Path to 0600 smtp-cred.nt file',
        type: 'string',
        default: '/etc/anydb/mail/smtp-cred.nt'
      })
      .option('host', { describe: 'Override SMTP host', type: 'string' })
      .option('port', {
        describe: 'Override SMTP port (465 or 587)',
        type: 'number'
      })
      .option('mode', {
        describe: 'TLS mode: tls (465) or starttls (587)',
        choices: ['tls', 'starttls']
      })
      .option('from', { describe: 'Override sender address', type: 'string' })
      .option('ehlo-host', {
        describe: 'Override EHLO hostname',
        type: 'string'
      })
      .option('timeout-ms', {
        describe: 'Socket and STARTTLS timeout in milliseconds',
        type: 'number',
        default: 20000
      })
      .option('to', {
        describe: 'Recipient email(s), comma-separated',
        type: 'array'
      })
      .option('to-file', {
        describe: 'File containing one recipient email per line',
        type: 'string'
      })
      .option('to-conf', {
        describe: 'Private recipient module under ops/conf/',
        type: 'string',
        default: 'mail/testTo.js'
      })
      .option('subject', {
        describe: 'Email subject',
        type: 'string',
        default: 'AnyDB SMTP 测试邮件 / Test Email'
      })
      .option('body', { describe: 'Email body text', type: 'string' })
      .option('dry-run', {
        describe: 'Validate inputs and print plan without sending',
        type: 'boolean',
        default: false
      })
      .exitProcess(false)
      .fail((msg, err) => {
        throw err || new Error(msg)
      })
      .strict()
      .help()
      .parseSync()

  if (argv.help) return { exitCode: 0 }

  if (argv.toConf) {
    validateToConf(argv.toConf)
  }

  const raw_to = [...(argv.to ?? [])]
  if (argv.toFile) raw_to.push(await readToFile(argv.toFile))
  if (!raw_to.length && argv.toConf) {
    const mod = await importToConf(argv.toConf)
    if (Array.isArray(mod.default)) raw_to.push(...mod.default)
  }
  const to_li = recipientListParse(raw_to)
  if (!to_li.length) throw new Error('At least one recipient is required')

  const cred_explicit = hasCredFlag(args)

  let cred = {}
  if (cred_explicit) {
    cred = await readCred(argv.cred)
  } else if (env.SMTP_PASS) {
    cred = {
      smtp_host: env.SMTP_HOST || 'smtp.anydb.run',
      account: env.SMTP_USER || 'i@anydb.run',
      password: env.SMTP_PASS,
      port_smtps: env.SMTP_PORT || '465'
    }
  } else if (!argv.dryRun) {
    cred = await readCred(argv.cred)
  }

  const rawPort = argv.port ?? (cred.port_smtps || 465),
    port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SMTP port: ' + rawPort)
  }
  const mode = argv.mode ?? (port === 587 ? 'starttls' : 'tls'),
    host = validateSmtpHost(
      argv.host || cred.smtp_host || 'smtp.anydb.run',
      'host'
    ),
    from = validateEmail(argv.from || cred.account || 'i@anydb.run', 'from'),
    user = validateEmail(cred.account || from, 'user'),
    ehlo_host = validateDomainHost(
      argv.ehloHost || from.split('@')[1],
      'ehlo_host'
    ),
    pass = cred.password || '',
    auth_b64 = pass
      ? Buffer.from('\0' + user + '\0' + pass, 'utf8').toString('base64')
      : ''
  const secret_li = auth_b64 ? [auth_b64, pass] : [pass]

  if (!Number.isFinite(argv.timeoutMs) || argv.timeoutMs <= 0) {
    throw new Error('Invalid --timeout-ms: ' + argv.timeoutMs)
  }
  assertNoCtl(argv.subject, 'subject')
  if (argv.dryRun) {
    log(
      JSON.stringify({
        dryRun: true,
        host,
        port,
        mode,
        ehlo_host,
        from_masked: maskRecipient(from),
        count: to_li.length,
        to_masked_li: to_li.map(maskRecipient)
      })
    )
    return { exitCode: 0 }
  }
  assertNoCtl(pass, 'password')
  if (!pass) throw new Error('Missing SMTP password in cred file or SMTP_PASS')

  const body =
    argv.body ||
    '这是一封来自 AnyDB 邮件服务的真实投递测试邮件。\n' +
      'Host: ' +
      host +
      ':' +
      port +
      ' (' +
      mode +
      ')\n' +
      'Time: ' +
      new Date().toISOString() +
      '\n\n请直接回复此邮件以验证 SRS/ARC 转发链路。'

  let fail = 0
  for (const to of to_li) {
    try {
      const res = await sendOne(
        {
          host,
          port,
          mode,
          user,
          pass,
          from,
          ehlo_host,
          timeout_ms: argv.timeoutMs
        },
        to,
        argv.subject,
        body
      )
      log(
        [
          'ok',
          maskRecipient(res.to),
          res.ms + 'ms',
          res.msg_id,
          redactSensitiveInText(res.detail, to_li, secret_li)
        ].join('\t')
      )
    } catch (err) {
      fail++
      log(
        [
          'fail',
          maskRecipient(to),
          redactSensitiveInText(String(err?.message ?? err), to_li, secret_li)
        ].join('\t')
      )
    }
  }
  return { exitCode: fail ? 1 : 0 }
}

if (import.meta.main) {
  const { exitCode } = await runSendCli(hideBin(process.argv))
  if (exitCode) process.exitCode = exitCode
}
