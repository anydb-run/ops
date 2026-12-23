{
  lib,
  pkgs,
  nixpkgs,
  host,
  ver,
  isVm,
  ...
}: {
  imports =
    [
      ./disk.nix
      ./grow.nix
      ./net.nix
      ./ssh.nix
    ]
    ++ lib.optionals isVm [
      "${nixpkgs}/nixos/modules/profiles/qemu-guest.nix"
    ];

  services.qemuGuest.enable = isVm;
  i18n.defaultLocale = host.locale or "en_US.UTF-8";
  time.timeZone = host.timezone or "UTC";

  nix.settings.experimental-features = ["nix-command" "flakes"];

  environment.systemPackages = with pkgs; [
    rsync
    zstd
    btrfs-progs
    e2fsprogs
    gptfdisk
    cloud-utils
    lvm2
  ];

  boot = {
    kernelPackages =
      if (host.virt or "") == "kvm" && (host.guest_kernel or false)
      then pkgs.linuxPackagesFor (import ../kernel { inherit pkgs; })
      else pkgs.${ver.kernel};
    tmp = {
      useTmpfs = false;
      cleanOnBoot = false;
    };
    initrd = {
      supportedFilesystems = ["btrfs" "ext4" "vfat"];
      allowMissingModules = true;
      availableKernelModules = [
        "btrfs"
        "ext4"
        "vfat"
        "virtio_pci"
        "virtio_scsi"
        "virtio_blk"
        "virtio_net"
        "virtio_mmio"
        "nvme"
        "dm_mod"
        "ahci"
        "ata_piix"
        "sd_mod"
        "sr_mod"
        "xen_blkfront"
        "hv_vmbus"
        "hv_storvsc"
        "vmw_pvscsi"
        "e1000"
        "e1000e"
        "igb"
        "ixgbe"
        "r8169"
      ];
    };
    kernelParams =
      if pkgs.stdenv.hostPlatform.system == "aarch64-linux"
      then [
        "console=ttyAMA0,115200"
        "console=tty0"
      ]
      else [
        "console=ttyS0"
        "console=tty0"
      ];
  };

  documentation = {
    enable = false;
    doc.enable = false;
    info.enable = false;
    man.enable = false;
    nixos.enable = false;
  };

  systemd.tmpfiles.rules = [
    "d /tmp 1777 root root 3d"
    "d /var/tmp 1777 root root 3d"
  ];

  security.sudo = {
    enable = true;
    extraConfig = ''
      root ALL=(ALL) NOPASSWD: ALL
    '';
  };

  system.stateVersion = ver.stateVersion;
}
