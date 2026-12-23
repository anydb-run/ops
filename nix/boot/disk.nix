{
  lib,
  pkgs,
  host,
  ...
}: let
  rawLvSize = host.raw_lv_size or "";
  rawLv = rawLvSize != "";
  layout = (import ./layout.nix) rawLv;
  noCow = map (vol: vol.mountpoint) (lib.filter (vol: vol.noCow) layout);
  subvolumes = lib.listToAttrs (map (vol:
    lib.nameValuePair "/${vol.name}" {
      inherit (vol) mountpoint;
      mountOptions = vol.options;
    }) layout);
  mounts = lib.listToAttrs (map (vol:
    lib.nameValuePair vol.mountpoint {
      device = "/dev/disk/by-label/NIXOS";
      fsType = "btrfs";
      options = ["subvol=/${vol.name}"] ++ vol.options;
      inherit (vol) neededForBoot;
    }) layout);
in {
  boot.loader = {
    timeout = 3;
    grub = {
      enable = true;
      useOSProber = false;
      configurationLimit = 8;
      efiSupport = true;
      efiInstallAsRemovable = true;
      devices = lib.mkForce ["nodev"];
    };
    efi = {
      efiSysMountPoint = "/boot/efi";
      canTouchEfiVariables = false;
    };
  };

  # Declarative non-LVM GPT layout reference only (raw_lv_size hosts provision
  # LVM2 vg0 in lib/build.js); fileSystems below own all mounts by LABEL so
  # NixOS preserves x-initrd.mount on neededForBoot subvolumes across any disk name.
  disko.enableConfig = false;
  disko.devices.disk.main = {
    type = "disk";
    device = host.disk or "/dev/sda";
    imageSize = "3G";
    content = {
      type = "gpt";
      partitions = {
        bios_boot = {
          size = "1M";
          type = "EF02";
        };
        esp = {
          size = "256M";
          type = "EF00";
          content = {
            type = "filesystem";
            format = "vfat";
            extraArgs = ["-F" "32" "-n" "ESP"];
            mountpoint = "/boot/efi";
            mountOptions = ["noatime" "umask=0077"];
          };
        };
        boot = {
          size = "1G";
          type = "8300";
          content = {
            type = "filesystem";
            format = "ext4";
            extraArgs = ["-F" "-L" "BOOT"];
            mountpoint = "/boot";
            mountOptions = ["noatime"];
          };
        };
        primary = {
          size = "100%";
          type = "8300";
          content = {
            type = "btrfs";
            extraArgs = ["-f" "-L" "NIXOS"];
            inherit subvolumes;
          };
        };
      };
    };
  };

  fileSystems = mounts // {
    "/boot" = {
      device = "/dev/disk/by-label/BOOT";
      fsType = "ext4";
      options = ["noatime"];
    };
    "/boot/efi" = {
      device = "/dev/disk/by-label/ESP";
      fsType = "vfat";
      options = ["noatime" "umask=0077"];
    };
  };

  services.lvm.enable = lib.mkIf rawLv true;
  environment.etc."lvm/lvm.conf".text = lib.mkIf rawLv (lib.mkAfter ''
    devices/issue_discards = 1
  '');
  boot.initrd = lib.mkIf rawLv {
    services.lvm.enable = true;
    kernelModules = ["dm_mod"];
  };

  system.activationScripts.setNoCow = ''
    for dir in ${lib.escapeShellArgs noCow}; do
      if ${pkgs.util-linux}/bin/findmnt -rn -M "$dir" -t btrfs >/dev/null; then
        ${pkgs.e2fsprogs}/bin/chattr +C "$dir" || echo "NoCOW unavailable on $dir" >&2
      fi
    done
  '';
}
