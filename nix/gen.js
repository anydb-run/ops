#!/usr/bin/env bun

import nixGen, { GEN_HOSTS, GEN_SSH_PUB } from './lib/gen.js'

const res = await nixGen()
console.log('Generated:', res[GEN_HOSTS], res[GEN_SSH_PUB])
