{pkgs, ...}: {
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

  # Runtime peer firewall loaded from /etc/anydb/peers.env (mode 0600) so no
  # cluster IP ever appears in the public repo or world-readable /nix/store.
  systemd.services.anydb-peers-fw = {
    description = "AnyDB Public-IP Peer Firewall Rules";
    wants = ["network-online.target"];
    after = ["network-online.target" "firewall.service"];
    wantedBy = ["multi-user.target"];
    path = [pkgs.iptables];
    serviceConfig = {
      Type = "oneshot";
      EnvironmentFile = "-/etc/anydb/peers.env";
      RemainAfterExit = true;
    };
    script = builtins.readFile ./peer.sh;
  };
}
