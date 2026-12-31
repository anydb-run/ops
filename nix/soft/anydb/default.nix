{
  pkgs,
  config,
  lib,
  ...
}: {
  users.users.anydb = {
    isSystemUser = true;
    group = "anydb";
    home = "/var/lib/anydb";
    createHome = true;
  };

  users.groups.anydb = {};

  systemd.tmpfiles.rules = [
    "d /opt/bin 0755 root root -"
    "d /etc/anydb 0750 root anydb -"
    "d /var/lib/anydb 0750 anydb anydb -"
  ];

  networking.firewall = lib.mkMerge [
    (lib.mkIf config.networking.nftables.enable {
      extraInputRules = "meta mark 0x616e6462 accept";
    })
    (lib.mkIf (!config.networking.nftables.enable) {
      extraCommands = ''
        iptables -C nixos-fw -m mark --mark 0x616e6462 -j nixos-fw-accept 2>/dev/null || iptables -I nixos-fw 1 -m mark --mark 0x616e6462 -j nixos-fw-accept
        ip6tables -C nixos-fw -m mark --mark 0x616e6462 -j nixos-fw-accept 2>/dev/null || ip6tables -I nixos-fw 1 -m mark --mark 0x616e6462 -j nixos-fw-accept
      '';
      extraStopCommands = ''
        iptables -D nixos-fw -m mark --mark 0x616e6462 -j nixos-fw-accept 2>/dev/null || true
        ip6tables -D nixos-fw -m mark --mark 0x616e6462 -j nixos-fw-accept 2>/dev/null || true
      '';
    })
  ];

  # Runtime peer firewall loaded from /etc/anydb/peers.env (mode 0600) so no
  # cluster IP ever appears in the public repo or world-readable /nix/store.
  systemd.services.anydb-peers-fw = {
    description = "AnyDB Public-IP Peer Firewall Rules";
    wants = ["network-online.target"];
    after = ["network-online.target" "firewall.service"];
    wantedBy = ["multi-user.target"];
    path = [pkgs.nftables];
    serviceConfig = {
      Type = "oneshot";
      EnvironmentFile = "-/etc/anydb/peers.env";
      RemainAfterExit = true;
    };
    script = builtins.readFile ./peer.sh;
  };
}
