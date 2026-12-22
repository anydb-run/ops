{
  host,
  lib,
  pkgs,
  ...
}: let
  hint = host.ipv6_neighbor_hint or [];
  gateway = host.ipv6_gw or "";
  isMac = mac: builtins.match "[0-9a-f][02468ace](:[0-9a-f]{2}){5}" mac != null;
in lib.mkIf (host.ipv6_recovery or false) {
  assertions = [{
    assertion = builtins.length hint == 2 && lib.all isMac hint && lib.hasPrefix "fe80:" gateway;
    message = "IPv6 recovery requires two unicast MACs and a link-local gateway.";
  }];
  systemd.services.ipv6-neighbor = {
    description = "Verify the uplink router by unicast if multicast discovery fails";
    wantedBy = ["multi-user.target"];
    wants = ["network-online.target"];
    after = ["network-online.target"];
    before = ["ntpd-rs.service"];
    path = [pkgs.iproute2 pkgs.iputils pkgs.coreutils];
    environment = {
      GATEWAY = gateway;
      UPLINK_MAC = builtins.elemAt hint 0;
      ROUTER_MAC = builtins.elemAt hint 1;
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = builtins.readFile ./neighbor.sh;
  };
}
