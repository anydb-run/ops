{...}: {
  imports = [
    (import ./service.nix {
      role = "mail";
      name = "anydb-mail";
      description = "AnyDB Multi-Tenant Cloud Mail Service";
      oomScore = -200;
      extraImports = [./ipv6-freebind.nix];
      extraTmpfiles = ["d /etc/anydb/mail 0750 root anydb -"];
      extraConditionPaths = ["/etc/anydb/mail/ip.nt"];
      after = ["anydb-ipv6-local-route.service"];
      wants = ["anydb-ipv6-local-route.service"];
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
