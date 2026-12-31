{
  config,
  lib,
  pkgs,
  ...
}: {
  environment.systemPackages = with pkgs; [compsize duperemove];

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

  systemd.services.disk-compact = {
    description = "Compact, recompress, and deduplicate Nix store and Btrfs filesystem";
    unitConfig.ConditionPathIsReadWrite = "/";
    path = with pkgs; [coreutils util-linux diffutils btrfs-progs e2fsprogs duperemove compsize config.nix.package systemd];
    script = builtins.readFile ./gc-boot.sh + builtins.readFile ./disk-compact.sh;
    serviceConfig = {
      Type = "oneshot";
      IOSchedulingClass = "idle";
      CPUSchedulingPolicy = "idle";
      PrivateMounts = true;
      RuntimeDirectory = "disk-compact";
      RuntimeDirectoryMode = "0700";
      TimeoutStartSec = "2h";
    };
  };

  systemd.timers.disk-compact = {
    description = "Weekly Btrfs recompression and deduplication";
    wantedBy = ["timers.target"];
    timerConfig = {
      OnCalendar = "Sat *-*-* 03:30:00";
      RandomizedDelaySec = "30min";
      Persistent = true;
    };
  };

  systemd.services.disk-compact-firstboot = {
    description = "Trigger initial post-install disk compaction once";
    unitConfig.ConditionPathExists = "!/var/lib/disk-compact.done";
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${pkgs.systemd}/bin/systemctl start --no-block disk-compact.service";
    };
  };

  systemd.timers.disk-compact-firstboot = {
    description = "Run initial disk compaction after first boot";
    wantedBy = ["timers.target"];
    timerConfig = {
      OnBootSec = "15min";
    };
  };
}
