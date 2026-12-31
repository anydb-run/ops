{
  description = "Three-layer hardware-adaptive NixOS system";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    disko = {
      url = "github:nix-community/disko";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = {
    nixpkgs,
    disko,
    home-manager,
    ...
  }: let
    lib = nixpkgs.lib;
    ver = builtins.fromJSON (builtins.readFile ./ver.json);
    hostsPath = ./.gen/hosts.json;
    sshPubPath = ./.gen/ssh.pub;
    hosts =
      if builtins.pathExists hostsPath
      then builtins.fromJSON (builtins.readFile hostsPath)
      else [];
    sshPub =
      if builtins.pathExists sshPubPath
      then lib.strings.trim (builtins.readFile sshPubPath)
      else "";
    mkSystem = host: full:
      lib.nixosSystem {
        system = host.system or "x86_64-linux";
        specialArgs = {
          inherit nixpkgs host hosts ver sshPub;
          isVm = builtins.elem (host.virt or "") ["qemu" "kvm" "google"];
          rawLv = (host.raw_lv_size or "") != "";
        };
        modules = [
          { networking.hostName = host.name; }
          disko.nixosModules.disko
          ./boot
        ] ++ lib.optionals full [
          { nixpkgs.config.allowUnfree = true; }
          home-manager.nixosModules.home-manager
          ./mod
          ./soft
        ];
      };
    linuxSystems = ["x86_64-linux" "aarch64-linux"];
    forLinux = f: lib.genAttrs linuxSystems (system: f nixpkgs.legacyPackages.${system});
  in {
    lib = {
      layout = (import ./boot/layout.nix) false;
      hostLayout = builtins.listToAttrs (map (host: let
        rawLvSize = host.raw_lv_size or "";
        rootLvSize = host.root_lv_size or "";
        rawLvCnt = host.raw_lv_cnt or (if rawLvSize == "" then 0 else 1);
      in {
        name = host.name;
        value = {
          inherit (host) boot_sizes;
          raw_lv_size = rawLvSize;
          root_lv_size = rootLvSize;
          raw_lv_cnt = rawLvCnt;
          volumes = (import ./boot/layout.nix) (rawLvSize != "");
        };
      }) hosts);
    };

    nixosConfigurations = builtins.listToAttrs (
      lib.concatMap (host: [
        {
          name = "${host.name}-boot";
          value = mkSystem host false;
        }
        {
          name = host.name;
          value = mkSystem host true;
        }
      ])
      hosts
    );

    packages = forLinux (pkgs: (import ./kernel/variant_li.nix { inherit pkgs; }) // {
      guest-kernel = import ./kernel { inherit pkgs; };
      grub2 = pkgs.grub2;
      static-zstd = pkgs.pkgsStatic.zstd;
      static-busybox = pkgs.pkgsStatic.busybox;
      img-tools = pkgs.symlinkJoin {
        name = "nix-img-tools";
        paths = with pkgs; [
          bash
          btrfs-progs
          diffutils
          dosfstools
          e2fsprogs
          gptfdisk
          grub2
          lvm2
          nixos-install-tools
          parted
          util-linux
          zstd
        ];
      };
    });
  };
}
