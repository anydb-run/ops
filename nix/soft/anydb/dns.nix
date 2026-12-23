{...}: {
  imports = [
    (import ./service.nix {
      role = "dns";
      name = "anydb-dns";
      description = "AnyDB Authoritative DNS Service";
      oomScore = -200;
      after = [];
      wants = [];
      socketDescription = "AnyDB Authoritative DNS Socket";
      socketConfig = {
        ListenStream = ["[::]:53"];
        ListenDatagram = ["[::]:53"];
        Accept = "no";
        BindIPv6Only = "both";
        FreeBind = true;
        Backlog = 2048;
        ReusePort = true;
      };
    })
  ];

  networking.firewall = {
    allowedTCPPorts = [53];
    allowedUDPPorts = [53];
  };
}
