{
  name,
  role,
  oomScore,
  description ? "AnyDB ${role}",
  execArgs ? "--config /etc/anydb/${role}.nt",
  extraImports ? [],
  extraTmpfiles ? [],
  extraConditionPaths ? [],
  requires ? [],
  after ? ["anydb-peers-fw.service" "sys-tune.service"],
  wants ? ["anydb-peers-fw.service"],
  socketDescription ? null,
  socketConfig ? null,
  extra ? {},
}: {
  lib,
  pkgs,
  ...
}: let
  bin = "/opt/bin/${name}";
  configFile = "/etc/anydb/${role}.nt";
  work = "/var/lib/anydb/${role}";
  hasSocket = socketConfig != null;
  unitRequires = requires ++ lib.optional hasSocket "${name}.socket";
  unitAfter = ["network-online.target"] ++ after ++ lib.optional hasSocket "${name}.socket";
  unitWants = ["network-online.target"] ++ wants;
in {
  imports = [./default.nix] ++ extraImports;
  systemd.tmpfiles.rules =
    [
      "z ${bin} 0755 root root -"
      "d ${work} 0750 anydb anydb -"
    ]
    ++ extraTmpfiles;
  systemd.sockets = lib.mkIf hasSocket {
    ${name} = {
      description =
        if socketDescription != null
        then socketDescription
        else "${description} Socket";
      wantedBy = ["sockets.target"];
      inherit socketConfig;
    };
  };
  systemd.services.${name} = {
    inherit description;
    requires = lib.mkIf (unitRequires != []) unitRequires;
    after = unitAfter;
    wants = unitWants;
    wantedBy = ["multi-user.target"];
    unitConfig = {
      ConditionPathExists = [bin configFile] ++ extraConditionPaths;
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
      ExecStart = "${bin} ${execArgs}";
      ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
    } // extra;
  };
}
