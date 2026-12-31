{
  config,
  lib,
  pkgs,
  ...
}: {
  nix.gc = {
    automatic = true;
    dates = "daily";
    randomizedDelaySec = "2h";
    # Age-based deletion would also discard the retained rollback generation.
    options = "";
    persistent = true;
  };

  systemd.services.nix-gc = {
    path = with pkgs; [coreutils util-linux diffutils config.nix.package];
    preStart =
      builtins.readFile ./gc-boot.sh
      + ''
        guard_generations --delete-generations +2
      '';
  };

  nix.optimise = {
    automatic = true;
    dates = ["Wed *-*-* 03:30:00"];
  };

  nix.extraOptions = ''
    !include /run/nix-tune.conf
  '';

  systemd.timers.systemd-tmpfiles-clean.timerConfig = {
    OnBootSec = lib.mkForce "15min";
    OnUnitActiveSec = lib.mkForce "1d";
  };

  systemd.coredump.settings.Coredump = {
    ProcessSizeMax = "256M";
    ExternalSizeMax = "256M";
    MaxUse = "512M";
    KeepFree = "2G";
  };

  systemd.tmpfiles.rules = [
    # systemd already ages coredumps. Avoid a second rule for the same directory.
    "e /root/.cache/ops/systems - - - 30d"
    "e /var/cache/mise/downloads-cas - - - 7d"
    "e /var/cache/mise/invocation-downloads - - - 7d"
    "e /root/.cache/mise/downloads-cas - - - 7d"
    "e /root/.cache/mise/invocation-downloads - - - 7d"
    "e /opt/mise/downloads - - - 7d"
    "e /root/.cache/nix - - - 7d"
    "e /root/.cache/go-build - - - 7d"
    "e /root/.cache/node-gyp - - - 7d"
    "e /root/.cache/pip - - - 7d"
    "e /root/.cache/typescript - - - 7d"
    "e /root/.cache/uv - - - 7d"
    "e /root/.npm/_logs - - - 7d"
  ];
}
