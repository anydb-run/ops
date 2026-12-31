import { CONTABO_AUTH, CONTABO_SSH_SECRET } from 'conf/os/SETUP.js'

const AUTH_URL =
    'https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token',
  API_BASE = 'https://api.contabo.com/v1',
  hostnameCheck = (name) => {
    if (
      typeof name !== 'string' ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(name)
    )
      throw new Error('Invalid Debian hostname')
  },
  apiHeaders = (token) => ({
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
    'x-request-id': crypto.randomUUID()
  }),
  contaboToken = async () => {
    const [client_id, client_secret, username, password] = CONTABO_AUTH,
      res = await fetch(AUTH_URL, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id,
          client_secret,
          username,
          password,
          grant_type: 'password'
        })
      }),
      data = await res.json()
    if (!res.ok || !data.access_token) {
      throw new Error('Contabo auth failed: HTTP ' + res.status)
    }
    return data.access_token
  },
  contaboFetch = async (token, path, method = 'GET', body = null) => {
    const opt = {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
      headers: apiHeaders(token)
    }
    if (body !== null) opt.body = JSON.stringify(body)
    const res = await fetch(API_BASE + path, opt)
    if (!res.ok)
      throw new Error(
        'Contabo API ' + method + ' failed (HTTP ' + res.status + ')'
      )
    const text = await res.text()
    return text ? JSON.parse(text) : {}
  },
  contaboInstanceByHost = async (token, name, ipv4) => {
    const data = await contaboFetch(token, '/compute/instances?size=100'),
      inst = contaboInstancePick(data.data || [], name, ipv4)
    if (!inst) {
      throw new Error('Contabo instance not found: ' + name + ' (' + ipv4 + ')')
    }
    return inst
  },
  contaboSshSecretEnsure = async (token, pub_key) => {
    const data = await contaboFetch(token, '/secrets?size=100'),
      existing = (data.data || []).find(
        (item) => item.name === CONTABO_SSH_SECRET && item.type === 'ssh'
      )
    if (existing) {
      if (existing.value?.trim() !== pub_key) {
        await contaboFetch(token, '/secrets/' + existing.secretId, 'PATCH', {
          name: CONTABO_SSH_SECRET,
          value: pub_key
        })
      }
      return existing.secretId
    }
    const created = await contaboFetch(token, '/secrets', 'POST', {
        name: CONTABO_SSH_SECRET,
        value: pub_key,
        type: 'ssh'
      }),
      id = created.data?.[0]?.secretId
    if (!id) throw new Error('Contabo failed to create SSH secret')
    return id
  },
  contaboDebianImageId = async (token) => {
    const data = await contaboFetch(token, '/compute/images?size=100'),
      img = contaboDebianPick(data.data || [])
    if (!img) throw new Error('Contabo standard Debian image not found')
    return img.imageId
  }

export const contaboInstancePick = (inst_li, name, ipv4) => {
    // Reinstall only when both identifiers refer to a single instance.
    if (!name || !ipv4) return
    const matches = inst_li.filter(
      (item) =>
        (item.displayName === name || item.name === name) &&
        item.ipConfig?.v4?.ip === ipv4
    )
    if (matches.length === 1) return matches[0]
  },
  contaboDebianPick = (img_li) => {
    const cand_li = img_li.filter(
      (item) =>
        /^debian-\d+$/.test(item.name || '') && !item.name.includes('plesk')
    )
    cand_li.sort(
      (left, right) => Number(right.name.slice(7)) - Number(left.name.slice(7))
    )
    return cand_li[0]
  },
  contaboCloudInitMake = (pub_key, name) => {
    hostnameCheck(name)
    return [
      '#cloud-config',
      'preserve_hostname: false',
      'hostname: ' + JSON.stringify(name),
      'disable_root: false',
      'ssh_pwauth: false',
      'users:',
      '  - name: root',
      '    ssh_authorized_keys:',
      '      - ' + pub_key.trim(),
      'write_files:',
      '  - path: /etc/ssh/sshd_config.d/99-root.conf',
      '    content: |',
      '      PermitRootLogin prohibit-password',
      '      PasswordAuthentication no',
      'runcmd:',
      '  - systemctl reload ssh || systemctl restart ssh || true'
    ].join('\n')
  },
  contaboDebianCheck = async (name, ipv4) => {
    hostnameCheck(name)
    const token = await contaboToken(),
      inst = await contaboInstanceByHost(token, name, ipv4)
    await contaboDebianImageId(token)
    return inst.status
  },
  contaboDebianReinstall = async (name, ipv4, pub_key) => {
    const user_data = contaboCloudInitMake(pub_key, name),
      token = await contaboToken(),
      inst = await contaboInstanceByHost(token, name, ipv4),
      [secret_id, image_id] = await Promise.all([
        contaboSshSecretEnsure(token, pub_key.trim()),
        contaboDebianImageId(token)
      ]),
      inst_id = inst.instanceId
    await contaboFetch(token, '/compute/instances/' + inst_id, 'PUT', {
      imageId: image_id,
      defaultUser: 'root',
      sshKeys: [secret_id],
      userData: user_data
    })
    return [inst_id, image_id]
  }
