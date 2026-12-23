{
  name,
  role,
  oomScore,
  extra ? {},
}: {pkgs, ...}: let
  bin = "/opt/bin/${name}";
  configFile = "/etc/anydb/${role}.nt";
  work = "/var/lib/anydb/${role}";
in {
  imports = [./default.nix];
  systemd.tmpfiles.rules = [
    "z ${bin} 0755 root root -"
    "d ${work} 0750 anydb anydb -"
  ];
  systemd.services.${name} = {
    description = "AnyDB ${role}";
    after = ["network-online.target" "anydb-peers-fw.service" "sys-tune.service"];
    wants = ["network-online.target" "anydb-peers-fw.service"];
    wantedBy = ["multi-user.target"];
    unitConfig = {
      ConditionPathExists = [bin configFile];
      StartLimitBurst = 5;
      StartLimitIntervalSec = 60;
    };
    serviceConfig = {
      Type = "notify";
      NotifyAccess = "all";
      User = "anydb";
      Group = "anydb";
      WorkingDirectory = work;
      OOMScoreAdjust = oomScore;
      Restart = "always";
      RestartSec = "3s";
      TimeoutStopSec = "60s";
      KillMode = "mixed";
      LimitNOFILE = 1048576;
      LimitMEMLOCK = "infinity";
      TasksMax = "infinity";
      Environment = ["PATH=/run/current-system/sw/bin:/opt/bin" "RUST_LOG=info"];
      ExecStart = "${bin} --config ${configFile}";
      ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
    } // extra;
  };
}
