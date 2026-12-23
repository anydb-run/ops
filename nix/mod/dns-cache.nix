{
  config,
  lib,
  ...
}: let
  # Never forward to ourselves or to a loopback stub.
  upstream_li = let
    ip_li =
      lib.filter (
        ip:
          ip
          != "127.0.0.53"
          && ip != "127.0.0.1"
          && ip != "::1"
          && !(lib.hasPrefix "127." ip)
      )
      config.networking.nameservers;
  in
    if ip_li == []
    then ["1.1.1.1" "8.8.8.8"]
    else lib.unique ip_li;
in {
  assertions = [
    {
      assertion = !config.services.resolved.enable;
      message = "hickory-dns cache and systemd-resolved both bind 127.0.0.53";
    }
  ];

  # Local caching resolver for namespaces that expect a listener on
  # 127.0.0.53. The host's /etc/resolv.conf is left untouched.
  services.hickory-dns = {
    enable = true;
    settings = {
      listen_addrs_ipv4 = ["127.0.0.53"];
      listen_addrs_ipv6 = [];
      listen_port = 53;
      zones = [
        {
          zone = ".";
          zone_type = "External";
          stores = {
            type = "forward";
            name_servers =
              map (ip: {
                inherit ip;
                trust_negative_responses = false;
                connections = [
                  {protocol = {type = "udp";};}
                  {protocol = {type = "tcp";};}
                ];
              })
              upstream_li;
            options = {
              cache_size = 8192;
              positive_max_ttl = 3600;
              negative_max_ttl = 600;
              edns_payload_len = 1232;
              timeout = 20;
            };
          };
        }
      ];
    };
  };

  systemd.services.hickory-dns.unitConfig = {
    # Only spend memory on hosts that can afford it.
    ConditionMemory = "2G";
    # anydb-dns owns :53 when configured; do not fight it.
    ConditionPathExists = "!/etc/anydb/dns.nt";
  };
}
