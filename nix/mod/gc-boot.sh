# Shared by nix-gc preStart and disk-compact. Both call this outside conditionals.
set -euo pipefail

boot_file() {
  local ref=$1 source=$2 boot=${3:-/boot} image
  # GRUB on a separate /boot uses e.g. ($drive1)//kernels/<store-name>.
  [[ "$ref" =~ ^(\(\$drive[0-9]+\))?/+kernels/([[:alnum:]][[:alnum:]_.+-]*)$ ]] || return 1
  image="$boot/kernels/${BASH_REMATCH[2]}"
  [[ -f "$image" && -s "$image" && ! -L "$image" && -f "$source" && -s "$source" ]] &&
    cmp -s "$image" "$source"
}

boot_menu() {
  local generation=$1 boot=${2:-/boot} cmd file args kernel='' initrd='' state=outside
  while read -r cmd file args; do
    case "$cmd" in
      menuentry)
        state=outside
        if [[ "$args" == *'{' ]]; then state=menu; fi
        ;;
      linux)
        if [[ "$state" == menu && " $args " == *" init=$generation/init "* &&
              " $args " != *" init="*" init="* ]]; then
          kernel=$file
          state=kernel
        else
          state=outside
        fi
        ;;
      initrd)
        if [[ "$state" == kernel && -z "$args" ]]; then
          initrd=$file
          state=complete
        else
          state=outside
        fi
        ;;
      '}')
        if [[ "$state" == complete ]] &&
           boot_file "$kernel" "$generation/kernel" "$boot" &&
           boot_file "$initrd" "$generation/initrd" "$boot"; then
          return 0
        fi
        state=outside
        ;;
    esac
  done < "$boot/grub/grub.cfg"
  echo "Missing matching GRUB kernel and initrd for $generation" >&2
  return 1
}

guard_generations() {
  local generation arch fallback profile=/nix/var/nix/profiles/system
  mountpoint -q /boot
  mountpoint -q /boot/efi
  generation=$(readlink -e /run/current-system)
  [[ -f "$generation/init" && "$profile" -ef "$generation" ]] || {
    echo "Active system does not match the system profile" >&2
    return 1
  }

  # GRUB's configurationLimit builds the two-entry menu before pruning profiles.
  /run/current-system/bin/switch-to-configuration boot
  arch=$(uname -m)
  case "$arch" in
    x86_64) fallback=BOOTX64.EFI ;;
    aarch64) fallback=BOOTAA64.EFI ;;
    *) echo "Unknown boot architecture" >&2; return 1 ;;
  esac
  [[ -f "/boot/efi/EFI/BOOT/$fallback" && -s "/boot/efi/EFI/BOOT/$fallback" ]] || {
    echo "Missing EFI fallback $fallback" >&2
    return 1
  }
  boot_menu "$generation"
  [[ "$profile" -ef "$generation" && /run/current-system -ef "$generation" ]] || {
    echo "Active system changed during boot verification" >&2
    return 1
  }
  nix-env --profile "$profile" "$@"
}
