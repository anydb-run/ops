{host, lib, ...}: let
  buckets = host.conntrack_buckets or 0;
in {
  assertions = [{
    assertion = builtins.isInt buckets && (buckets == 0 || (buckets >= 1024 && buckets <= 1048576));
    message = "conntrack_buckets must be 0 (automatic) or 1024..1048576";
  }];
  # Reserve buckets at module load, never resize the live table.
  boot.extraModprobeConfig = lib.optionalString (buckets > 0) ''
    options nf_conntrack hashsize=${toString buckets}
  '';

  boot.kernelModules = ["tls" "sch_fq" "tcp_bbr" "nf_conntrack"];

  boot.kernel.sysctl = {
    "net.core.default_qdisc" = "fq";
    "net.core.netdev_max_backlog" = 16384;
    "net.core.netdev_budget" = 600;
    "net.core.netdev_budget_usecs" = 8000;
    "net.core.optmem_max" = 4194304;
    "net.ipv4.udp_rmem_min" = 16384;
    "net.ipv4.udp_wmem_min" = 16384;
    "net.ipv4.tcp_congestion_control" = "bbr";
    "net.ipv4.tcp_syncookies" = 1;
    "net.ipv4.tcp_shrink_window" = 1;
    "net.ipv4.tcp_mtu_probing" = 1;
    "net.ipv4.tcp_slow_start_after_idle" = 0;
    "net.ipv4.tcp_tw_reuse" = 1;
    "net.ipv4.ip_local_port_range" = "10240 65535";
    # Passive ECN negotiation also works on pre-AccECN kernels.
    "net.ipv4.tcp_ecn" = 2;
    "net.ipv4.tcp_keepalive_time" = 300;
    "net.ipv4.tcp_keepalive_intvl" = 30;
    "net.ipv4.tcp_keepalive_probes" = 3;

    "net.ipv4.conf.all.accept_redirects" = 0;
    "net.ipv4.conf.default.accept_redirects" = 0;
    "net.ipv4.conf.all.send_redirects" = 0;
    "net.ipv4.conf.default.send_redirects" = 0;
    "net.ipv6.conf.all.accept_redirects" = 0;
    "net.ipv6.conf.default.accept_redirects" = 0;
    "net.ipv4.conf.all.accept_source_route" = 0;
    "net.ipv4.conf.default.accept_source_route" = 0;
    "net.ipv6.conf.all.accept_source_route" = -1;
    "net.ipv6.conf.default.accept_source_route" = -1;
  };
}
