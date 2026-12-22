{pkgs, ...}: let
  name = "anydb-mail";
  bin = "/opt/bin/${name}";
  configFile = "/etc/anydb/mail.nt";
  ipConfigFile = "/etc/anydb/mail/ip.nt";
  work = "/var/lib/anydb/mail";
in {
  imports = [./default.nix ./ipv6-freebind.nix];

  networking.firewall.allowedTCPPorts = [25 465 587];

  systemd.tmpfiles.rules = [
    "z ${bin} 0755 root root -"
    "d /etc/anydb/mail 0750 root anydb -"
    "d ${work} 0750 anydb anydb -"
  ];

  systemd.sockets.${name} = {
    description = "AnyDB SMTP Socket";
    wantedBy = ["sockets.target"];
    socketConfig = {
      ListenStream = [25 465 587];
      Accept = "no";
      BindIPv6Only = "both";
      FreeBind = true;
      KeepAlive = true;
      KeepAliveTimeSec = 15;
      KeepAliveIntervalSec = 12;
      KeepAliveProbes = 3;
      Backlog = 2048;
    };
  };

  systemd.services.${name} = {
    description = "AnyDB Multi-Tenant Cloud Mail Service";
    requires = ["${name}.socket"];
    after = ["network-online.target" "anydb-ipv6-local-route.service" "${name}.socket"];
    wants = ["network-online.target" "anydb-ipv6-local-route.service"];
    wantedBy = ["multi-user.target"];
    unitConfig = {
      ConditionPathExists = [bin configFile ipConfigFile];
      StartLimitBurst = 5;
      StartLimitIntervalSec = 60;
    };
    serviceConfig = {
      Type = "notify";
      NotifyAccess = "all";
      User = "anydb";
      Group = "anydb";
      WorkingDirectory = work;
      OOMScoreAdjust = -200;
      Restart = "always";
      RestartSec = "3s";
      TimeoutStopSec = "60s";
      KillMode = "mixed";
      LimitNOFILE = 1048576;
      Environment = ["PATH=/run/current-system/sw/bin:/opt/bin" "RUST_LOG=info"];
      ExecStart = "${bin} --config ${configFile}";
      ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
    };
  };
}
