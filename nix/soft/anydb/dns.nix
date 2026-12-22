{pkgs, ...}: let
  name = "anydb-dns";
  bin = "/opt/bin/${name}";
  configFile = "/etc/anydb/dns.nt";
  work = "/var/lib/anydb/dns";
in {
  imports = [./default.nix];

  networking.firewall = {
    allowedTCPPorts = [53];
    allowedUDPPorts = [53];
  };

  systemd.tmpfiles.rules = [
    "z ${bin} 0755 root root -"
    "d ${work} 0750 anydb anydb -"
  ];

  systemd.sockets.${name} = {
    description = "AnyDB Authoritative DNS Socket";
    wantedBy = ["sockets.target"];
    socketConfig = {
      ListenStream = ["[::]:53"];
      ListenDatagram = ["[::]:53"];
      Accept = "no";
      BindIPv6Only = "both";
      FreeBind = true;
      Backlog = 2048;
      ReusePort = true;
    };
  };

  systemd.services.${name} = {
    description = "AnyDB Authoritative DNS Service";
    requires = ["${name}.socket"];
    after = ["network-online.target" "${name}.socket"];
    wants = ["network-online.target"];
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
