import { dirname, join } from 'node:path'

const DIR_CONF = join(dirname(dirname(import.meta.dirname)), 'conf')

export const DIR_NIX = dirname(import.meta.dirname),
  DIR_ROOT = dirname(DIR_NIX),
  DIR_GEN = join(DIR_NIX, '.gen'),
  DIR_DISK = join(DIR_NIX, 'disk'),
  DIR_CONF_DISK = join(DIR_CONF, 'disk'),
  DIR_CONF_VPS = join(DIR_CONF, 'vps'),
  SSH_KEY = join(DIR_CONF, 'ssh/id_ed25519'),
  SSH_PUB = join(DIR_CONF, 'ssh/id_ed25519.pub'),
  VER_PATH = join(DIR_NIX, 'ver.json')
