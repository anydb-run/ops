{
  pkgs,
  host,
  ver,
  ...
}: {
  imports = [./profile.nix] ++ map (name: ./. + "/${name}.nix") (host.soft or []);

  environment = {
    systemPackages = with pkgs; [
      libcxxStdenv
      tree-sitter
      dool

      zoxide
      atuin
      sshpass

      curl
      fd
      sd
      fzf
      wget
      unzip
      python3

      tmux
      ghostty.terminfo

      git
      git-lfs
      gh
      delta
      bat
      eza
      ripgrep

      duf
      ncdu
      htop
      lsof

      ethtool

      gnumake
      gcc
      pkg-config
      libtool
      shfmt
      fish
      jq
    ];

    enableAllTerminfo = false;

    variables = {
      PATH = [
        "/opt/bin"
        "/usr/local/bin"
      ];
      CC = "${pkgs.clang}/bin/clang";
      CXX = "${pkgs.clang}/bin/clang++";
      AR = "${pkgs.llvmPackages.llvm}/bin/llvm-ar";
      AS = "${pkgs.llvmPackages.llvm}/bin/llvm-as";
      LD = "${pkgs.llvmPackages.llvm}/bin/llvm-ld";
      LD_LIBRARY_PATH = "/run/current-system/sw/share/nix-ld/lib";
    };
  };

  programs = {
    zoxide.enable = true;
    nix-ld = {
      enable = true;
      libraries = with pkgs; [
        stdenv.cc.cc.lib
        openssl
      ];
    };
  };

  home-manager.backupFileExtension = "bak";
  home-manager.users.root = {
    home.stateVersion = ver.stateVersion;
  };
}
