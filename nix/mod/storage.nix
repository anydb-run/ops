{lib, pkgs, ...}: {
  # Leave the early daily GC window to Nix and the build caches.
  services.fstrim.interval = "Mon *-*-* 03:30:00";

  # Idle I/O priority alone cannot throttle scrub on none or mq-deadline.
  # btrfs-progs applies the per-device cap only for the duration of the scrub.
  services.btrfs.autoScrub = {
    enable = true;
    fileSystems = ["/"];
    interval = "Sun *-*-01..07 03:30:00";
    limit = "32M";
  };

  systemd.timers."btrfs-scrub@".timerConfig = {
    # Replace nixpkgs' one-day coalescing window with bounded jitter.
    AccuracySec = lib.mkForce "1min";
    RandomizedDelaySec = "30min";
  };

  # Reclaim empty block groups only. Relocation needs unallocated workspace.
  systemd.services.btrfs-balance = {
    description = "Reclaim empty Btrfs block groups";
    unitConfig.ConditionPathIsReadWrite = "/";
    script = ''
      ${pkgs.btrfs-progs}/bin/btrfs balance start -dusage=0,limit=20 -musage=0,limit=20 /
    '';
    serviceConfig = {
      Type = "oneshot";
      IOSchedulingClass = "idle";
      CPUSchedulingPolicy = "idle";
    };
  };

  systemd.timers.btrfs-balance = {
    description = "Weekly Btrfs empty block group cleanup";
    wantedBy = ["timers.target"];
    timerConfig = {
      OnCalendar = "Fri *-*-* 03:30:00";
      RandomizedDelaySec = "30min";
      Persistent = true;
    };
  };
}
