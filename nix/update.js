#!/usr/bin/env bun

import read from '@1-/read'
import write from '@3-/write'
import { argv } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import $ from 'lib/zx.js'
import { sysBuild } from './lib/build.js'
import {
  OPT_MESH,
  OPT_PREBUILT,
  OPT_UPGRADE_TOOLS,
  hostDeployLi
} from './lib/deploy.js'
import nixGen from './lib/gen.js'
import { sha256Sri } from './lib/hash.js'
import { hostLiResolve } from './lib/host.js'
import { NIX_FLAGS, flakeRef, nixEvalRaw } from './lib/nix.js'
import { DIR_NIX, DIR_ROOT, VER_PATH } from './lib/path.js'

const RELEASE_SYS_SLUG_LI = [
    ['x86_64-linux', 'linux-x86_64'],
    ['aarch64-linux', 'linux-aarch64']
  ],
  ET_SYS_SLUG_LI = [
    ...RELEASE_SYS_SLUG_LI,
    ['aarch64-darwin', 'macos-aarch64'],
    ['x86_64-windows', 'windows-x86_64'],
    ['aarch64-windows', 'windows-arm64']
  ],
  releaseHashFetch = async (url) => {
    const res = await fetch(url)
    if (!res.ok) {
      throw new Error('Failed to fetch ' + url + ': HTTP ' + res.status)
    }
    return sha256Sri(Buffer.from(await res.arrayBuffer()))
  },
  etHashFetch = async (et_ver, slug) => {
    const url =
      'https://github.com/EasyTier/EasyTier/releases/download/v' +
      et_ver +
      '/easytier-' +
      slug +
      '-v' +
      et_ver +
      '.zip'
    return releaseHashFetch(url)
  },
  jcodeLatest = async () => {
    const res = await fetch(
        'https://github.com/1jehuang/jcode/releases/latest',
        {
          redirect: 'manual'
        }
      ),
      loc = res.headers.get('location') || '',
      match = loc.match(/\/tag\/v([^/]+)$/)
    if (!match) {
      throw new Error(
        'Failed to resolve latest jcode release: HTTP ' + res.status
      )
    }
    return match[1]
  },
  jcodeHashFetch = async (jc_ver, slug) => {
    const url =
      'https://github.com/1jehuang/jcode/releases/download/v' +
      jc_ver +
      '/jcode-' +
      slug +
      '.tar.gz'
    return releaseHashFetch(url)
  },
  cli = await yargs(hideBin(argv))
    .scriptName('nix/update.js')
    .usage('Usage: $0 [host...] [--no-deploy] [--no-push] [--mesh]')
    .option('deploy', {
      type: 'boolean',
      default: true,
      description: 'Deploy and upgrade tools after update'
    })
    .option('push', {
      type: 'boolean',
      default: true,
      description: 'Commit and push nix/flake.lock and nix/ver.json'
    })
    .option('mesh', {
      type: 'boolean',
      default: false,
      description: 'Deploy over EasyTier mesh IPs instead of public IPv4'
    })
    .help()
    .parse()

await nixGen()

const flake_ref = flakeRef(DIR_NIX),
  cfg_ref = flake_ref + '#nixosConfigurations'

console.log('==> Updating nix/flake.lock...')
await $`nix ${NIX_FLAGS} flake update --flake ${flake_ref}`

const ver = JSON.parse(await read(VER_PATH)),
  release_expr =
    'c: let n = builtins.head (builtins.attrNames c); in c.${n}.pkgs.lib.trivial.release',
  latest_release = await nixEvalRaw(cfg_ref, release_expr, true)

let ver_changed = false
if (latest_release && /^\d{2}\.\d{2}$/.test(latest_release)) {
  if (ver.stateVersion !== latest_release) {
    console.log(
      '==> Updating ver.json stateVersion: ' +
        ver.stateVersion +
        ' -> ' +
        latest_release
    )
    ver.stateVersion = latest_release
    ver_changed = true
  }
}

for (const pkg of Object.keys(ver.soft || {})) {
  const latest_pkg =
    pkg === 'jcode'
      ? await jcodeLatest()
      : await nixEvalRaw(
          cfg_ref,
          'c: let n = builtins.head (builtins.attrNames c); in c.${n}.pkgs.' +
            pkg +
            '.version',
          true
        )
  if (latest_pkg && ver.soft[pkg] !== latest_pkg) {
    console.log(
      '==> Updating ver.json soft.' +
        pkg +
        ': ' +
        ver.soft[pkg] +
        ' -> ' +
        latest_pkg
    )
    ver.soft[pkg] = latest_pkg
    ver_changed = true
    if (pkg === 'easytier') {
      ver.softHash = ver.softHash || {}
      ver.softHash.easytier = {}
      for (const [sys, slug] of ET_SYS_SLUG_LI) {
        console.log('==> Computing EasyTier SRI hash for ' + sys + '...')
        ver.softHash.easytier[sys] = await etHashFetch(latest_pkg, slug)
      }
    }
    if (pkg === 'jcode') {
      ver.softHash = ver.softHash || {}
      ver.softHash.jcode = {}
      for (const [sys, slug] of RELEASE_SYS_SLUG_LI) {
        console.log('==> Computing jcode SRI hash for ' + sys + '...')
        ver.softHash.jcode[sys] = await jcodeHashFetch(latest_pkg, slug)
      }
    }
  }
}

if (ver_changed) {
  write(VER_PATH, JSON.stringify(ver, null, 2) + '\n')
}

const diff_rc = (
  await $`git -C ${DIR_ROOT} diff --quiet -- nix/flake.lock nix/ver.json`
    .quiet()
    .nothrow()
).exitCode
if (diff_rc === 0) {
  console.log('==> No changes in nix/flake.lock or nix/ver.json.')
  process.exit(0)
}

const host_li = hostLiResolve(cli._)
console.log('==> Pre-building target closures before commit/push...')
const prebuilt_li = await sysBuild(host_li)

if (cli.push) {
  await $`git -C ${DIR_ROOT} add nix/flake.lock nix/ver.json`
  await $`git -C ${DIR_ROOT} commit -m ${'chore(nix): update flake.lock and ver.json'}`
  await $`git -C ${DIR_ROOT} push`
}

if (cli.deploy) {
  await hostDeployLi(host_li, [
    [OPT_UPGRADE_TOOLS, true],
    [OPT_PREBUILT, prebuilt_li],
    [OPT_MESH, cli.mesh]
  ])
}
