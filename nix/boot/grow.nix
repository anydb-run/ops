{pkgs, ...}: {
  systemd.services.auto-grow-root = {
    description = "Auto-grow root partition and Btrfs filesystem to full disk";
    after = ["local-fs.target"];
    wantedBy = ["multi-user.target"];
    restartIfChanged = false;
    unitConfig.ConditionPathIsReadWrite = "/";
    script = ''
      set -euo pipefail
      # Only resize the image layout on a directly attached GPT partition.
      part_dev=$(${pkgs.coreutils}/bin/readlink -e /dev/disk/by-label/NIXOS) || exit 0
      src=$(${pkgs.util-linux}/bin/findmnt -nro SOURCE -t btrfs -M / --nofsroot) || exit 0
      [[ "$src" -ef "$part_dev" ]] || exit 0
      part_name=$(${pkgs.coreutils}/bin/basename "$part_dev")
      [[ -r /sys/class/block/$part_name/partition ]] || exit 0
      read -r part_num < "/sys/class/block/$part_name/partition" || exit 0
      [[ $part_num == 4 ]] || exit 0
      parent_name=$(${pkgs.util-linux}/bin/lsblk -nro PKNAME "$part_dev") || exit 0
      [[ -n $parent_name ]] || exit 0
      parent_dev="/dev/$parent_name"
      [[ $(${pkgs.util-linux}/bin/lsblk -dnro TYPE,PTTYPE "$parent_dev") == "disk gpt" ]] || exit 0
      # Sysfs sizes are in 512-byte sectors, including on 4Kn devices.
      read -r start < "/sys/class/block/$part_name/start" || exit 0
      read -r size < "/sys/class/block/$part_name/size" || exit 0
      read -r total < "/sys/class/block/$parent_name/size" || exit 0
      if (( total - start - size >= 20480 )); then
        ${pkgs.gptfdisk}/bin/sgdisk -e "$parent_dev" || exit 0
        ${pkgs.cloud-utils}/bin/growpart "$parent_dev" "$part_num" || exit 0
      fi
      ${pkgs.btrfs-progs}/bin/btrfs filesystem resize max / || echo "auto-grow-root: resize failed" >&2
    '';
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
  };
}
