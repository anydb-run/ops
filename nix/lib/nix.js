import $ from 'lib/zx.js'
import { DIR_NIX } from './path.js'

export const NIX_FLAGS = [
    '--extra-experimental-features',
    'nix-command flakes'
  ],
  flakeRef = (dir = DIR_NIX) => 'path:' + dir,
  nixBuild = async (ref_li, no_check = false) => {
    const run = no_check
        ? $({ env: { ...process.env, NIXOS_NO_CHECK: '1' } })
        : $,
      out_li = (
        await run`nix ${NIX_FLAGS} build --no-link --print-out-paths ${ref_li}`
      ).stdout
        .trim()
        .split('\n')
        .filter((line) => line.startsWith('/nix/store/'))
    if (out_li.length !== ref_li.length) {
      throw new Error('nix build output count mismatch: ' + out_li.join(', '))
    }
    return out_li
  },
  nixBuildOne = async (ref) => {
    const [out] = await nixBuild([ref])
    return out
  },
  nixEvalRaw = async (ref, apply_expr = '', nothrow = false) => {
    const cmd = apply_expr
        ? $`nix ${NIX_FLAGS} eval --raw ${ref} --apply ${apply_expr}`.quiet()
        : $`nix ${NIX_FLAGS} eval --raw ${ref}`.quiet(),
      res = nothrow ? await cmd.nothrow() : await cmd
    return res.stdout.trim()
  },
  nixEvalJson = async (ref) =>
    (await $`nix ${NIX_FLAGS} eval --json ${ref}`).stdout.trim(),
  nixPathSize = async (store_path) => {
    const raw = (
      await $`nix ${NIX_FLAGS} path-info -S ${store_path}`
    ).stdout.trim()
    return Number(raw.split(/\s+/).pop() || 0)
  }
