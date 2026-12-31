import { describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  credNtParse,
  dotStuff,
  maskRecipient,
  mimeBuild,
  readCredSafe,
  recipientListParse,
  runSendCli,
  smtpSendOne,
  validateDomainHost,
  validateEmail,
  validateSmtpHost,
  validateToConf
} from '../tool/mail/sendTest.js'

describe('mail sendTest parser and MIME safety', () => {
  test('credNtParse reads key/value pairs ignoring comments', () => {
    const parsed = credNtParse(
      '# comment\naccount: i@anydb.run\nsmtp_host: smtp.anydb.run\nport_smtps: 465\npassword: secret\n'
    )
    expect(parsed).toEqual({
      account: 'i@anydb.run',
      smtp_host: 'smtp.anydb.run',
      port_smtps: '465',
      password: 'secret'
    })
  })

  test('recipientListParse deduplicates and rejects invalid addresses or NUL', () => {
    expect(
      recipientListParse([
        'a@example.org, b@example.org\nA@example.org; c@example.org'
      ])
    ).toEqual(['a@example.org', 'b@example.org', 'c@example.org'])
    expect(recipientListParse(['a@example.org', 'b@example.org'])).toEqual([
      'a@example.org',
      'b@example.org'
    ])
    expect(() => recipientListParse(['not-an-email'])).toThrow()
    expect(() => recipientListParse(['secret.bad@private.test'])).not.toThrow()
    let badMsg = ''
    try {
      recipientListParse(['bad..secret@private-corp.test'])
    } catch (err) {
      badMsg = String(err?.message ?? err)
    }
    expect(badMsg).not.toContain('bad..secret')
    expect(() => recipientListParse(['a@example.org\0'])).toThrow()
  })

  test('dotStuff handles LF, CRLF, leading dot, and bare CR before dot', () => {
    expect(dotStuff('line1\n.hidden')).toBe('line1\r\n..hidden')
    expect(dotStuff('line1\r.hidden')).toBe('line1\r\n..hidden')
    expect(dotStuff('.first\r.\r\n.last')).toBe('..first\r\n..\r\n..last')
  })

  test('mimeBuild dot-stuffs body, encodes UTF-8 subject, and blocks CRLF', () => {
    const raw = mimeBuild(
      'i@anydb.run',
      'a@example.org',
      '测试邮件',
      'line1\r.hidden',
      '<id@anydb.run>',
      new Date('2026-12-30T00:00:00Z')
    )
    expect(raw).toContain('Subject: =?UTF-8?B?')
    expect(raw).toContain('Message-ID: <id@anydb.run>')
    expect(raw).toContain('\r\n..hidden')
    expect(() =>
      mimeBuild('i@anydb.run\r\nBcc: x@y.org', 'a@example.org', 'hi', 'body')
    ).toThrow()
    expect(() =>
      mimeBuild('i@anydb.run', 'a@example.org', 'hi\r\nX-Injected: 1', 'body')
    ).toThrow()
  })
})

describe('mail sendTest input and credential hardening (GV2_46)', () => {
  test('validateEmail / validateDomainHost / validateSmtpHost reject CRLF, NUL, and malformed hosts', () => {
    expect(validateEmail('I@AnyDB.Run', 'from')).toBe('i@anydb.run')
    expect(() => validateEmail('i@anydb.run\r\nBcc: x@y.org', 'from')).toThrow()
    expect(() => validateEmail('i@anydb.run\0', 'user')).toThrow()
    expect(() => validateEmail('bad..dot@example.org', 'from')).toThrow()
    let fromMsg = ''
    try {
      validateEmail('bad..secret@private-corp.test', 'from')
    } catch (err) {
      fromMsg = String(err?.message ?? err)
    }
    expect(fromMsg).not.toContain('bad..secret')
    expect(validateDomainHost('Mail.AnyDB.Run', 'ehlo_host')).toBe(
      'mail.anydb.run'
    )
    expect(() =>
      validateDomainHost('evil.com\r\nMAIL FROM:<>', 'ehlo_host')
    ).toThrow()
    expect(() => validateDomainHost('bad..host.org', 'ehlo_host')).toThrow()
    expect(validateSmtpHost('127.0.0.1', 'host')).toBe('127.0.0.1')
    expect(() => validateSmtpHost('smtp.anydb.run\n', 'host')).toThrow()
  })

  test('validateToConf blocks path traversal and absolute paths', () => {
    expect(validateToConf('mail/testTo.js')).toBe('mail/testTo.js')
    for (const bad of [
      '../secret.js',
      'mail/../../etc/passwd',
      '/etc/passwd',
      'mail\\..\\testTo.js',
      'mail/%2e%2e/secret.js',
      '.'
    ]) {
      expect(() => validateToConf(bad)).toThrow()
    }
  })

  test('readCredSafe rejects 0644 and symlink cred files, accepts 0600 regular files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-sendtest-cred-'))
    try {
      const cred0600 = join(dir, 'ok-cred.nt'),
        cred0644 = join(dir, 'wide-cred.nt'),
        credLink = join(dir, 'link-cred.nt'),
        body =
          'account: i@anydb.run\nsmtp_host: smtp.anydb.run\nport_smtps: 465\npassword: test-pass\n'

      await writeFile(cred0600, body, 'utf8')
      await chmod(cred0600, 0o600)
      const parsed = await readCredSafe(cred0600)
      expect(parsed.account).toBe('i@anydb.run')
      expect(parsed.password).toBe('test-pass')

      await writeFile(cred0644, body, 'utf8')
      await chmod(cred0644, 0o644)
      await expect(readCredSafe(cred0644)).rejects.toThrow(/0600/)

      await symlink(cred0600, credLink)
      await expect(readCredSafe(credLink)).rejects.toThrow(/symlink/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('CLI masks recipient emails in both --dry-run and live stdout without leaking plaintext', async () => {
    const secretA = 'topsecret.alice@private-corp.test',
      secretB = 'bob.hidden@secret-domain.test',
      secretFrom = 'secret.sender@private-corp.test',
      secretPass = 'unit-test-only-pass',
      maskA = maskRecipient(secretA),
      maskB = maskRecipient(secretB),
      dryLogs = []

    expect(maskA).toStartWith('private-corp.test#')
    expect(maskA).not.toContain('topsecret.alice')
    expect(maskB).toStartWith('secret-domain.test#')
    expect(maskB).not.toContain('bob.hidden')

    const dryRes = await runSendCli(['--dry-run'], {
      importToConf: async () => ({ default: [secretA, secretB] }),
      log: (line) => dryLogs.push(line),
      env: {}
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryLogs.length).toBe(1)
    const dryText = dryLogs.join('\n')
    expect(dryText).not.toContain(secretA)
    expect(dryText).not.toContain(secretB)
    expect(dryText).not.toContain('topsecret.alice')
    expect(dryText).not.toContain('bob.hidden')
    const dryJson = JSON.parse(dryText)
    expect(dryJson.to_masked_li).toEqual([maskA, maskB])
    expect(dryJson.to_li).toBeUndefined()
    expect(dryJson.from_masked).toBe(maskRecipient('i@anydb.run'))
    expect(dryJson.from).toBeUndefined()

    const senderLogs = []
    const senderRes = await runSendCli(
      ['--dry-run', '--to', 'a@example.org', '--from', secretFrom],
      {
        log: (line) => senderLogs.push(line),
        env: {}
      }
    )
    expect(senderRes.exitCode).toBe(0)
    const senderText = senderLogs.join('\n')
    expect(senderText).not.toContain(secretFrom)
    expect(senderText).not.toContain('secret.sender')
    expect(JSON.parse(senderText).from_masked).toBe(maskRecipient(secretFrom))

    const liveLogs = [],
      liveAuthB64 = Buffer.from(
        '\0i@anydb.run\0' + secretPass,
        'utf8'
      ).toString('base64')
    const liveRes = await runSendCli([], {
      importToConf: async () => ({ default: [secretA, secretB] }),
      log: (line) => liveLogs.push(line),
      env: {
        SMTP_HOST: 'smtp.anydb.run',
        SMTP_USER: 'i@anydb.run',
        SMTP_PASS: secretPass,
        SMTP_PORT: '465'
      },
      sendOne: async (_cfg, to) => {
        if (to === secretB) {
          throw new Error(
            '550 5.1.1 <' +
              secretB +
              '> (alias of ' +
              secretA +
              ') from i@anydb.run pass ' +
              secretPass +
              ' auth ' +
              liveAuthB64 +
              ': User unknown'
          )
        }
        return {
          ok: true,
          to,
          msg_id: '<msg@anydb.run>',
          ms: 12,
          detail: '250 2.0.0 queued for <' + to + '>'
        }
      }
    })
    expect(liveRes.exitCode).toBe(1)
    const liveText = liveLogs.join('\n')
    expect(liveText).not.toContain(secretA)
    expect(liveText).not.toContain(secretB)
    expect(liveText).not.toContain('topsecret.alice')
    expect(liveText).not.toContain('bob.hidden')
    expect(liveText).not.toContain('i@anydb.run')
    expect(liveText).not.toContain(secretPass)
    expect(liveText).not.toContain(liveAuthB64)
    expect(liveText).toContain('ok\t' + maskA)
    expect(liveText).toContain('fail\t' + maskB)

    // Short password contained inside auth_b64 must not break auth_b64 redaction.
    const shortPass = 'A',
      shortAuthB64 = Buffer.from(
        '\0i@anydb.run\0' + shortPass,
        'utf8'
      ).toString('base64'),
      shortLogs = []
    expect(shortAuthB64).toContain(shortPass)
    const shortRes = await runSendCli(['--to', secretA], {
      log: (line) => shortLogs.push(line),
      env: {
        SMTP_HOST: 'smtp.anydb.run',
        SMTP_USER: 'i@anydb.run',
        SMTP_PASS: shortPass,
        SMTP_PORT: '465'
      },
      sendOne: async () => {
        throw new Error('535 bad auth ' + shortAuthB64)
      }
    })
    expect(shortRes.exitCode).toBe(1)
    expect(shortLogs.join('\n')).not.toContain(shortAuthB64)
    expect(shortLogs.join('\n')).toContain('535 bad auth [redacted]')
  })

  test('CLI rejects CRLF --from/--ehlo-host/user, unsafe --to-conf, and 0644 or symlink --cred', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-sendtest-cli-'))
    try {
      const okCred = join(dir, 'ok.nt'),
        wideCred = join(dir, 'wide.nt'),
        linkCred = join(dir, 'link.nt')
      await writeFile(
        okCred,
        'account: i@anydb.run\nsmtp_host: smtp.anydb.run\npassword: secret\n',
        'utf8'
      )
      await chmod(okCred, 0o600)
      await symlink(okCred, linkCred)
      await writeFile(
        wideCred,
        'account: i@anydb.run\nsmtp_host: smtp.anydb.run\npassword: secret\n',
        'utf8'
      )
      await chmod(wideCred, 0o644)

      await expect(
        runSendCli(
          [
            '--dry-run',
            '--to',
            'a@example.org',
            '--from',
            'i@anydb.run\r\nBcc: evil@example.org'
          ],
          { env: {} }
        )
      ).rejects.toThrow()

      await expect(
        runSendCli(
          [
            '--dry-run',
            '--to',
            'a@example.org',
            '--ehlo-host',
            'anydb.run\r\nAUTH PLAIN'
          ],
          { env: {} }
        )
      ).rejects.toThrow()

      await expect(
        runSendCli(['--dry-run', '--to', 'a@example.org'], {
          env: {
            SMTP_HOST: 'smtp.anydb.run',
            SMTP_USER: 'i@anydb.run\r\nMAIL FROM:<>',
            SMTP_PASS: 'unit-test-pass'
          }
        })
      ).rejects.toThrow()

      await expect(
        runSendCli(['--dry-run', '--to-conf', '../secret.js'], { env: {} })
      ).rejects.toThrow(/to-conf/i)

      const okLogs = []
      const okRes = await runSendCli(
        ['--dry-run', '--cred', okCred, '--to', 'a@example.org'],
        { log: (line) => okLogs.push(line), env: {} }
      )
      expect(okRes.exitCode).toBe(0)
      expect(okLogs.join('\n')).not.toContain('i@anydb.run')

      await expect(
        runSendCli(['--dry-run', '--cred', wideCred, '--to', 'a@example.org'], {
          env: {}
        })
      ).rejects.toThrow(/0600/)

      await expect(
        runSendCli(['--dry-run', '--cred', linkCred, '--to', 'a@example.org'], {
          env: {}
        })
      ).rejects.toThrow(/symlink/i)

      await expect(
        runSendCli(['--cred', wideCred, '--to', 'a@example.org'], { env: {} })
      ).rejects.toThrow(/0600/)

      await expect(
        runSendCli(['--cred', linkCred, '--to', 'a@example.org'], { env: {} })
      ).rejects.toThrow(/symlink/i)

      // Explicit --cred must take precedence over SMTP_PASS env var.
      let usedCfg = null
      const prefRes = await runSendCli(
        ['--cred', okCred, '--to', 'a@example.org'],
        {
          env: {
            SMTP_HOST: 'override.example.test',
            SMTP_USER: 'env@example.test',
            SMTP_PASS: 'env-pass-should-not-win'
          },
          sendOne: async (cfg, to) => {
            usedCfg = cfg
            return {
              ok: true,
              to,
              msg_id: '<id@anydb.run>',
              ms: 1,
              detail: '250 OK'
            }
          },
          log: () => {}
        }
      )
      expect(prefRes.exitCode).toBe(0)
      expect(usedCfg.pass).toBe('secret')
      expect(usedCfg.host).toBe('smtp.anydb.run')

      // Invalid --port must fail before --dry-run returns.
      for (const badPort of ['0', '65536', '1.5']) {
        await expect(
          runSendCli(
            ['--dry-run', '--port', badPort, '--to', 'a@example.org'],
            { env: {} }
          )
        ).rejects.toThrow(/Invalid SMTP port/)
      }

      // --cred appearing as the value of --subject or --body must not trigger readCred.
      for (const valFlag of ['--subject', '--body']) {
        const res = await runSendCli(
          ['--dry-run', '--to', 'a@example.org', valFlag, '--cred'],
          {
            env: {},
            log: () => {},
            readCred: async () => {
              throw new Error('readCred should not be called for ' + valFlag)
            }
          }
        )
        expect(res.exitCode).toBe(0)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('smtpSendOne rejects invalid mode, bounds reply buffer, and rejects malformed replies', async () => {
    for (const badMode of ['plain', '', undefined]) {
      await expect(
        smtpSendOne(
          {
            host: '127.0.0.1',
            port: 25,
            mode: badMode,
            user: 'i@anydb.run',
            pass: 'unit-test-pass',
            from: 'i@anydb.run',
            ehlo_host: 'anydb.run',
            timeout_ms: 100
          },
          'a@example.org',
          'bad mode',
          'body'
        )
      ).rejects.toThrow(/Invalid SMTP TLS mode/)
    }

    const runMockServer = async (onConn, mode = 'starttls') => {
      const sockets = new Set(),
        server = net.createServer((sock) => {
          sockets.add(sock)
          sock.on('close', () => sockets.delete(sock))
          onConn(sock)
        })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const addr = server.address()
        await smtpSendOne(
          {
            host: '127.0.0.1',
            port: addr.port,
            mode,
            user: 'i@anydb.run',
            pass: 'unit-test-pass',
            from: 'i@anydb.run',
            ehlo_host: 'anydb.run',
            timeout_ms: 500
          },
          'a@example.org',
          'probe',
          'body'
        )
      } finally {
        for (const s of sockets) s.destroy()
        await new Promise((resolve) => server.close(resolve))
      }
    }

    await expect(
      runMockServer((sock) => {
        sock.write('220Xmalformed\r\n')
      })
    ).rejects.toThrow(/Malformed SMTP reply line/)

    await expect(
      runMockServer((sock) => {
        sock.write('220-mock-smtp.test\r\n250 mismatched greeting\r\n')
      })
    ).rejects.toThrow(/Inconsistent SMTP multiline reply code/)

    await expect(
      runMockServer((sock) => {
        sock.write('220 mock-smtp.test ESMTP\r\n')
        let buf = ''
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (buf.includes('EHLO ')) {
            sock.write('250-mock-smtp.test\r\n550 mismatched ehlo\r\n')
          }
        })
      })
    ).rejects.toThrow(/Inconsistent SMTP multiline reply code/)

    await expect(
      runMockServer((sock) => {
        sock.write('220 mock-smtp.test ESMTP\r\n')
        let buf = ''
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (buf.includes('EHLO ')) {
            sock.write(
              '250-mock-smtp.test\r\n251-middle mismatch\r\n250 STARTTLS\r\n'
            )
          }
        })
      })
    ).rejects.toThrow(/Inconsistent SMTP multiline reply code/)

    await expect(
      runMockServer((sock) => {
        sock.write('220 ' + 'a'.repeat(70 * 1024))
      })
    ).rejects.toThrow(/buffer exceeded/)
  })

  test('smtpSendOne times out when STARTTLS handshake stalls after 220', async () => {
    const sockets = new Set()
    const server = net.createServer((sock) => {
      sockets.add(sock)
      sock.on('close', () => sockets.delete(sock))
      sock.write('220 mock-smtp.test ESMTP\r\n')
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        while (buf.includes('\r\n')) {
          const idx = buf.indexOf('\r\n'),
            line = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          if (line.startsWith('EHLO ')) {
            sock.write('250-mock-smtp.test\r\n250 STARTTLS\r\n')
          } else if (line === 'STARTTLS') {
            sock.write('220 Ready to start TLS\r\n')
            // Intentionally stall TLS handshake without sending ServerHello.
          }
        }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address(),
        t0 = Date.now()
      await expect(
        smtpSendOne(
          {
            host: '127.0.0.1',
            port: addr.port,
            mode: 'starttls',
            user: 'i@anydb.run',
            pass: 'unit-test-pass',
            from: 'i@anydb.run',
            ehlo_host: 'anydb.run',
            timeout_ms: 120
          },
          'a@example.org',
          'STARTTLS timeout probe',
          'body'
        )
      ).rejects.toThrow(/timeout/i)
      expect(Date.now() - t0).toBeLessThan(2000)
    } finally {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
