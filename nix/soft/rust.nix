{pkgs, ...}: let
  rustTargetDir = "/tmp/rust/target";
  kacheCacheDir = "/tmp/rust/kache";
  cargoHome = "/opt/rust";
in {
  environment = {
    systemPackages = with pkgs; [
      rustup
      cargo-binstall
      clang
      llvmPackages.llvm
      kache
    ];

    variables = {
      CARGO_HOME = cargoHome;
      RUSTUP_HOME = cargoHome;
      CARGO_TARGET_DIR = rustTargetDir;
      KACHE_CACHE_DIR = kacheCacheDir;
      RUSTC_WRAPPER = "${pkgs.kache}/bin/kache";
      PATH = ["${cargoHome}/bin"];
    };

    etc."kache/config.toml".text = ''
      [cache]
      local_store = "${kacheCacheDir}"
      local_max_size = "48GiB"
      auto_gc = true
      gc_max_age_hours = 168
      auto_clean_idle_targets_days = 3
      auto_clean_orphaned_targets = true
      auto_clean_outdated_units = true
      auto_recover_targets = true
      auto_recover_min_free_bytes = "10GiB"
    '';
  };

  systemd.tmpfiles.rules = [
    "d /tmp/rust 0755 root root -"
    "d ${rustTargetDir} 0755 root root -"
    "d ${kacheCacheDir} 0700 root root -"
    "x /tmp/rust"
    "e ${cargoHome}/tmp - - - 3d"
    "e ${cargoHome}/downloads - - - 3d"
    "e /root/.cache/kache - - - 7d"
  ];

  systemd.services.rust-cache-gc = {
    description = "Periodic Rust build cache cleanup";
    script = ''
      export HOME=/root
      export CARGO_HOME=${cargoHome}
      export RUSTUP_HOME=${cargoHome}
      export CARGO_TARGET_DIR=${rustTargetDir}
      export KACHE_CACHE_DIR=${kacheCacheDir}

      # Cargo owns registry and git cache eviction. Never unlink live build units.
      if ${pkgs.procps}/bin/pgrep -x 'cargo|rustc|rustup' >/dev/null; then
        exit 0
      fi
      ${pkgs.kache}/bin/kache gc --stale-schema
      ${pkgs.kache}/bin/kache gc --max-age 7d
    '';
    serviceConfig = {
      Type = "oneshot";
      IOSchedulingClass = "idle";
      CPUSchedulingPolicy = "idle";
    };
  };

  systemd.timers.rust-cache-gc = {
    description = "Daily Rust target and build cache cleanup";
    wantedBy = ["timers.target"];
    timerConfig = {
      OnCalendar = "daily";
      RandomizedDelaySec = "1h";
      Persistent = true;
    };
  };
}
