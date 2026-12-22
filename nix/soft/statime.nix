{
  lib,
  host,
  pkgs,
  ...
}: let
  defaultNts = [
    "time.cloudflare.com"
    "virginia.time.system76.com"
    "ohio.time.system76.com"
    "oregon.time.system76.com"
    "nts.time.nl"
    "nts.netnod.se"
    "ptbtime1.ptb.de"
    "ntp.neu.edu.cn"
    "ntp1.neu.edu.cn"
  ];
  ntsSources =
    if (host.ntp_nts or []) != []
    then lib.unique host.ntp_nts
    else defaultNts;
  gai = pkgs.writeText "ntp-gai.conf" ''
    precedence ::ffff:0:0/96 100
    precedence ::/0 40
  '';
  extendedSlew = host.nts_extended_slew or false;
  stepLimit = {
    forward = 1000;
    backward = 0;
  };
in {
  # Statime (formerly ntpd-rs; 1.9.0 in nixpkgs-unstable until 2.0 lands)
  services.timesyncd.enable = lib.mkForce false;
  services.ntp.enable = lib.mkForce false;
  services.chrony.enable = lib.mkForce false;
  networking.timeServers = lib.mkForce [];

  assertions = [
    {
      assertion = builtins.length ntsSources >= 3;
      message = "ntpd-rs requires at least three distinct NTS sources.";
    }
  ];

  systemd.services.ntpd-rs = {
    after = ["network-online.target" "nss-lookup.target"];
    before = ["time-sync.target"];
    wants = ["network-online.target" "time-sync.target"];
    serviceConfig = {
      # Limit address ordering to this service on broken IPv6 uplinks.
      BindReadOnlyPaths = lib.optional (host.nts_prefer_ipv4 or false) "${gai}:/etc/gai.conf";
      Nice = -15;
      OOMScoreAdjust = -500;
    };
  };

  services.ntpd-rs = {
    enable = true;
    useNetworkingTimeServers = false;
    settings = {
      source-defaults = {
        initial-poll-interval = 6;
        poll-interval-limits = {
          min = 6;
          max = 11;
        };
      };

      synchronization = {
        minimum-agreeing-sources = 3;
        # A daemon restart during database operation is also a startup.
        startup-step-panic-threshold = stepLimit;
        single-step-panic-threshold = stepLimit;
        warn-on-jump = true;
        algorithm = {
          # Keep the correction below the daemon's 495 ppm absolute limit.
          step-threshold = if extendedSlew then 3.0 else 1.0;
        } // lib.optionalAttrs extendedSlew {
          slew-maximum-frequency-offset = 0.0004;
        };
      };

      source =
        map
        (s: {
          mode = "nts";
          address = s;
        })
        ntsSources;
    };
  };
}
