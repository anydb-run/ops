{...}: {
  imports = [
    (import ./service.nix {
      role = "mail";
      name = "anydb-mail";
      description = "AnyDB Multi-Tenant Cloud Mail Service";
      binPath = "/opt/bin/anydbd";
      execArgs = "--conf-dir /etc/anydb --roles mail";
      oomScore = -200;
      extraImports = [./ipv6-freebind.nix];
      extraTmpfiles = ["d /etc/anydb/mail 0750 root anydb -"];
      extraConditionPaths = ["/etc/anydb/mail/ip.nt" "/etc/anydb/node.nt" "/etc/anydb/dkim.nt"];
      extra = {
        AmbientCapabilities = ["CAP_NET_BIND_SERVICE"];
        CapabilityBoundingSet = ["CAP_NET_BIND_SERVICE"];
      };
      after = ["anydb-peers-fw.service" "sys-tune.service" "anydb-ipv6-local-route.service"];
      wants = ["anydb-peers-fw.service" "anydb-ipv6-local-route.service"];
      socketDescription = "AnyDB SMTP Socket";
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
    })
  ];

  networking.firewall.allowedTCPPorts = [25 465 587];
}
