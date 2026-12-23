{pkgs}: let
  release = builtins.fromJSON (builtins.readFile ./release.json);
  inherit (pkgs) lib stdenv;
  inherit (release) version sha256;
  src = pkgs.fetchurl {
    url = "https://cdn.kernel.org/pub/linux/kernel/v${lib.versions.major version}.x/linux-${version}.tar.xz";
    inherit sha256;
  };
  # Preserve the locked NixOS architecture, hardening and cgroup defaults.
  seed = pkgs.linux_7_3;
  configfile = stdenv.mkDerivation {
    pname = "linux-kvm-config";
    inherit src version;
    nativeBuildInputs = with pkgs; [bison flex perl bc pahole];
    dontConfigure = true;
    buildPhase = ''
      patchShebangs scripts
      awk -f ${./guest.awk} ${seed.configfile} > .config
      scripts/config --disable RUST --disable LOCALVERSION_AUTO \
        --disable MEM_ALLOC_PROFILING --disable MEM_ALLOC_PROFILING_ENABLED_BY_DEFAULT \
        --enable TCP_CONG_BBR --disable DEFAULT_CUBIC --enable DEFAULT_BBR \
        --enable NET_SCH_FQ --enable LRU_GEN --enable LRU_GEN_ENABLED \
        --enable ZRAM_BACKEND_ZSTD --enable ZRAM_DEF_COMP_ZSTD \
        --enable IO_URING --enable BPF_JIT_ALWAYS_ON \
        --disable HZ_1000 --enable HZ_250
      make ARCH=${stdenv.hostPlatform.linuxArch} CC=${lib.getExe stdenv.cc.cc} LD=${lib.getExe' stdenv.cc.bintools.bintools "ld"} olddefconfig
      for flag in MODULES BLK_DEV_INITRD EFI_STUB DEVTMPFS IKCONFIG_PROC \
        VIRTIO_PCI VIRTIO_BLK SCSI_VIRTIO BLK_DEV_SD VIRTIO_NET VIRTIO_CONSOLE \
        EXT4_FS VFAT_FS BTRFS_FS BTRFS_FS_POSIX_ACL NLS_CODEPAGE_437 NLS_ISO8859_1 \
        CGROUPS MEMCG BPF_SYSCALL BPF_JIT BPF_JIT_ALWAYS_ON XDP_SOCKETS DEBUG_INFO_BTF \
        IO_URING BLK_DEV_DM DM_MIRROR CRC32_ARCH IPV6 TUN WIREGUARD VETH BRIDGE \
        NETFILTER_XTABLES NF_TABLES NFT_COMPAT NF_CONNTRACK NF_NAT \
        IP_NF_MATCH_RPFILTER IP6_NF_MATCH_RPFILTER NETFILTER_XT_MATCH_CONNTRACK \
        TLS TCP_CONG_BBR DEFAULT_BBR NET_SCH_FQ TCP_CONG_CUBIC ZRAM ZRAM_BACKEND_ZSTD LRU_GEN_ENABLED; do
        grep -Eq "^CONFIG_$flag=[ym]$" .config || { echo "Missing $flag" >&2; exit 1; }
      done
    '';
    installPhase = "cp .config $out";
  };
in
  pkgs.linuxManualConfig {
    inherit version src configfile;
    modDirVersion = lib.versions.pad 3 version;
    inherit (seed) features;
    config = { CONFIG_MODULES = "y"; CONFIG_FW_LOADER = "y"; CONFIG_RUST = "n"; };
  }
