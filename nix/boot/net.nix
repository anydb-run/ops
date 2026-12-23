{
  lib,
  host,
  hosts,
  ...
}: let
  hasV4Static = (host ? ipv4) && (host ? ipv4_gw) && host.ipv4 != "" && host.ipv4_gw != "";
  hasV6Static = (host ? ipv6) && (host ? ipv6_gw) && host.ipv6 != "" && host.ipv6_gw != "";
  v4Prefix = toString (host.ipv4_prefix or 24);
  v6Prefix = toString (host.ipv6_prefix or 64);
  # Alibaba, Cloudflare, Google and Tencent public DNS.
  defaultDnsV4 = [
    "223.5.5.5"
    "1.1.1.1"
    "8.8.8.8"
    "119.29.29.29"
    "223.6.6.6"
    "1.0.0.1"
    "8.8.4.4"
    "182.254.116.116"
  ];
  defaultDnsV6 = [
    "2400:3200::1"
    "2606:4700:4700::1111"
    "2001:4860:4860::8888"
    "2402:4e00::"
    "2400:3200:baba::1"
    "2606:4700:4700::1001"
    "2001:4860:4860::8844"
    "2402:4e00:1::"
  ];
  dnsV4 =
    if (host.dns_v4 or []) != []
    then host.dns_v4
    else defaultDnsV4;
  dnsV6 =
    if (host.dns_v6 or []) != []
    then host.dns_v6
    else defaultDnsV6;
  dnsAll = dnsV4 ++ lib.optionals hasV6Static dnsV6;
  extraHostsLines =
    lib.concatMapStringsSep "\n" (
      item:
        lib.optionalString (item ? ipv4) "${item.ipv4} ${item.name}"
    )
    hosts;
in {
  imports = [./neighbor.nix];

  networking = {
    useNetworkd = true;
    useDHCP = false;
    enableIPv6 = true;
    tempAddresses = "disabled";
    nameservers = dnsAll;
    resolvconf.enable = false;
    extraHosts = extraHostsLines;
    firewall = {
      enable = true;
      allowedTCPPorts = [22];
    };
  };

  # Write the public DNS list straight to /etc/resolv.conf instead of running
  # the systemd-resolved stub and cache on 127.0.0.53.
  services.resolved.enable = lib.mkForce false;

  environment.etc."resolv.conf".text = ''
    # Alibaba, Cloudflare, Google and Tencent public DNS.
    ${lib.concatMapStringsSep "\n" (ip: "nameserver " + ip) dnsAll}
    options edns0
  '';

  systemd.network = {
    enable = true;
    networks."10-uplink" = {
      matchConfig = {
        Name = host.uplink or "en* eth*";
        Type = "ether";
      };
      address =
        lib.optionals hasV4Static ["${host.ipv4}/${v4Prefix}"]
        ++ lib.optionals hasV6Static ["${host.ipv6}/${v6Prefix}"];
      routes =
        lib.optionals hasV4Static [
          {
            Gateway = host.ipv4_gw;
            GatewayOnLink = true;
          }
        ]
        ++ lib.optionals hasV6Static [
          {
            Destination = "::/0";
            Gateway = host.ipv6_gw;
            # Match the cloud image for link-local next hops. NDP is still required.
            GatewayOnLink = lib.hasPrefix "fe80:" (lib.toLower host.ipv6_gw);
          }
        ];
      networkConfig = {
        DHCP =
          if hasV4Static
          then "no"
          else if hasV6Static
          then "ipv4"
          else "yes";
        DNS = dnsAll;
        IPv6AcceptRA = !hasV6Static;
        IPv6PrivacyExtensions = false;
      };
      linkConfig.RequiredForOnline = "routable";
    };
  };
}
