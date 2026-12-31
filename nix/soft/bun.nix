{
  name,
  description,
  calendar ? "*-*-* *:*:05",
  timeout ? 55,
}: { lib, ... }: let
  unit = "ops-${name}";
  script = "/opt/${name}/${name}.js";
  settings = "/etc/${unit}/config.json";
  daemon = calendar == null;
in {
  systemd.services.${unit} = {
    inherit description;
    environment.BUN_CONFIG_HTTP_IDLE_TIMEOUT = "15";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    wantedBy = lib.optional daemon "multi-user.target";
    unitConfig.ConditionPathExists = [ script settings ];
    serviceConfig = {
      Type = if daemon then "simple" else "oneshot";
      ExecStart = "/opt/mise/installs/bun/latest/bin/bun ${script}";
      LoadCredential = "config.json:${settings}";
      TimeoutStartSec = timeout;
      DynamicUser = true;
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectHome = true;
      ProtectSystem = "strict";
      UMask = "0077";
    } // lib.optionalAttrs daemon {
      Restart = "always";
      RestartSec = "3s";
      RuntimeMaxSec = "2h";
      TimeoutStopSec = "45s";
    };
  };

  systemd.timers = lib.optionalAttrs (!daemon) {
    ${unit} = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = calendar;
        AccuracySec = "1s";
      };
    };
  };
}
