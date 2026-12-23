{pkgs, ...}: let
  days = 185;
  loginRotation = {
    frequency = "daily";
    minsize = "0";
    rotate = days;
    maxage = days;
    compress = true;
    compresscmd = "${pkgs.zstd}/bin/zstd";
    uncompresscmd = "${pkgs.zstd}/bin/unzstd";
    compressoptions = "-q -T1 -3";
    compressext = ".zst";
    dateext = true;
  };
in {
  services.journald.settings.Journal = {
    Storage = "persistent";
    Compress = "yes";
    MaxRetentionSec = "${toString days}day";
    MaxFileSec = "1day";
    RuntimeMaxUse = "100M";
    SystemMaxFileSize = "64M";
    SystemMaxFiles = 512;
    SystemMaxUse = "2G";
    SystemKeepFree = "12G";
  };

  services.logrotate.settings = {
    "/var/log/wtmp" = loginRotation;
    "/var/log/btmp" = loginRotation;
  };

  systemd.tmpfiles.rules = [
    "h /var/log/journal - - - - +C"
    "h /var/log/journal/%m - - - - +C"
  ];

  systemd.services.journal-archive = {
    description = "Archive completed UTC hours of the system journal";
    after = ["systemd-journal-flush.service" "time-sync.target"];
    path = [pkgs.coreutils pkgs.findutils pkgs.systemd pkgs.zstd];
    environment.RETENTION_DAYS = toString days;
    script = builtins.readFile ./journal-archive.sh;
    serviceConfig = {
      Type = "oneshot";
      LogsDirectory = "archive/journal";
      LogsDirectoryMode = "0700";
      UMask = "0077";
      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
      NoNewPrivileges = true;
      Nice = 15;
      IOSchedulingClass = "idle";
      LimitFSIZE = "1G";
      TimeoutStartSec = "45min";
    };
  };

  systemd.timers.journal-archive = {
    wantedBy = ["timers.target"];
    timerConfig = {
      OnCalendar = "*-*-* *:05:00 UTC";
      OnBootSec = "10min";
      RandomizedDelaySec = "2min";
      Persistent = true;
    };
  };
}
