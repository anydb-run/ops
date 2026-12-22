#!/usr/bin/env bun

import { argv } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_NAME } from 'lib/host/flat.js'
import { IMG_SHA256, IMG_ZST, bootImgBuild, sysBuild } from './lib/build.js'
import nixGen from './lib/gen.js'
import { hostLiResolve } from './lib/host.js'

const cli = await yargs(hideBin(argv))
  .scriptName('nix/build.js')
  .usage('Usage: $0 [host...] [--sys]')
  .option('sys', {
    type: 'boolean',
    default: false,
    description: 'Build full NixOS closures instead of minimal boot raw images'
  })
  .help()
  .parse()

await nixGen()

const host_li = hostLiResolve(cli._)

if (cli.sys) {
  const out_li = await sysBuild(host_li)
  for (let i = 0; i < host_li.length; ++i) {
    console.log(host_li[i][HOST_NAME] + ' ' + out_li[i])
  }
} else {
  if (cli._.length === 0) {
    throw new Error('Specify at least one host name or IP for boot image build')
  }
  for (const item of host_li) {
    const name = item[HOST_NAME],
      img = await bootImgBuild(name)
    console.log(name + ' ' + img[IMG_ZST] + ' ' + img[IMG_SHA256])
  }
}
