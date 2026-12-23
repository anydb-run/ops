{config, lib, ...}: {
  nix.gc = {
    automatic = true;
    dates = "daily";
    randomizedDelaySec = "2h";
    options = "--delete-older-than 7d";
    persistent = true;
  };

  systemd.services.nix-gc = {
    preStart = ''
      ${config.nix.package}/bin/nix-env --profile /nix/var/nix/profiles/system --delete-generations +2
    '';
    postStop = ''
      /run/current-system/bin/switch-to-configuration boot || true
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
