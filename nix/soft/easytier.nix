{
  pkgs,
  ver,
  ...
}: let
  etVer = ver.soft.easytier;
  sys = pkgs.stdenv.hostPlatform.system;
  archSlug =
    if sys == "aarch64-linux"
    then "linux-aarch64"
    else "linux-x86_64";
  etZip = pkgs.fetchurl {
    url = "https://github.com/EasyTier/EasyTier/releases/download/v${etVer}/easytier-${archSlug}-v${etVer}.zip";
    hash = ver.softHash.easytier.${sys};
  };
  et = pkgs.runCommand "easytier-${etVer}" {nativeBuildInputs = [pkgs.unzip];} ''
    mkdir -p $out/bin tmp
    unzip -qo ${etZip} -d tmp
    install -m 0755 tmp/easytier-${archSlug}/easytier-core $out/bin/easytier-core
    install -m 0755 tmp/easytier-${archSlug}/easytier-cli $out/bin/easytier-cli
  '';
in {
  environment.systemPackages = [et];

  networking.firewall = {
    allowedTCPPorts = [11010];
    allowedUDPPorts = [11010 11012];
    trustedInterfaces = ["et0"];
  };

  systemd.tmpfiles.rules = [
    "d /var/log/easytier 0750 root root 3d"
    "e /var/log/easytier - - - 3d"
  ];

  # Config lives at /etc/easytier/config.toml (mode 0600, synced by nix/lib/sync.js)
  # so network_secret never enters the world-readable /nix/store.
  systemd.services.easytier = {
    description = "EasyTier Mesh Daemon";
    wants = ["network-online.target" "nss-lookup.target"];
    after = ["network-online.target" "nss-lookup.target"];
    wantedBy = ["multi-user.target"];
    unitConfig = {
      ConditionPathExists = "/etc/easytier/config.toml";
      StartLimitIntervalSec = 0;
    };
    serviceConfig = {
      Type = "simple";
      ExecStart = "${et}/bin/easytier-core -c /etc/easytier/config.toml --console-log-level off --file-log-level off";
      LogsDirectory = "easytier";
      LogsDirectoryMode = "0750";
      Restart = "always";
      RestartSec = "3s";
      LimitNOFILE = 65536;
    };
  };
}
