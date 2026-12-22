{pkgs, ...}: let
  name = "anydb-dns-verify";
  bin = "/opt/bin/${name}";
  configFile = "/etc/anydb/dns-verify.nt";
  work = "/var/lib/anydb/dns-verify";
in {
  imports = [./default.nix];

  # External verification daemon only dials public UDP/TCP 53 outbound and
  # reports back over cluster peer allow-list ports; no public port is opened.
  systemd.tmpfiles.rules = [
    "z ${bin} 0755 root root -"
    "d ${work} 0750 anydb anydb -"
  ];

  systemd.services.${name} = {
    description = "AnyDB External DNS Verification Daemon";
    after = ["network-online.target" "anydb-peers-fw.service"];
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
      OOMScoreAdjust = 100;
      Restart = "always";
      RestartSec = "5s";
      TimeoutStopSec = "30s";
      KillMode = "mixed";
      LimitNOFILE = 65536;
      Environment = ["PATH=/run/current-system/sw/bin:/opt/bin" "RUST_LOG=info"];
      ExecStart = "${bin} --config ${configFile}";
      ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
    };
  };
}
