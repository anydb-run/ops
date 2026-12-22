{
  pkgs,
  lib,
  ...
}: let
  ipCfgPath = "/etc/anydb/mail/ip.nt";
  ndppdConf = "/run/anydb/ndppd.conf";
in {
  imports = [./default.nix];

  # Allow non-local IPv4/IPv6 binds so each mail node can send from any address
  # inside its assigned /64 prefix without pre-creating millions of interfaces.
  boot.kernel.sysctl = {
    "net.ipv6.ip_nonlocal_bind" = 1;
    "net.ipv4.ip_nonlocal_bind" = 1;
  };

  systemd.services.anydb-ipv6-local-route = {
    description = "AnyDB Mail IPv6 Local Route Setup";
    after = ["network-online.target"];
    wants = ["network-online.target"];
    wantedBy = ["multi-user.target"];
    path = [pkgs.iproute2 pkgs.python3 pkgs.coreutils];
    unitConfig = {
      # Presence of /etc/anydb/mail/ip.nt marks this host as mail-capable.
      ConditionPathExists = ipCfgPath;
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      set -euo pipefail
      mkdir -p /run/anydb
      python3 - "${ipCfgPath}" "${ndppdConf}" <<'PY'
import ipaddress, pathlib, subprocess, sys

cfg_path = pathlib.Path(sys.argv[1])
ndppd_path = pathlib.Path(sys.argv[2])
text = cfg_path.read_text(encoding="utf-8")

cur = None
entry_li = []
for raw in text.splitlines():
    line = raw.split("#", 1)[0].rstrip()
    if not line.strip():
        continue
    stripped = line.lstrip()
    if stripped.startswith("- prefix:"):
        if cur:
            entry_li.append(cur)
        cur = {"prefix": stripped.split(":", 1)[1].strip(), "prefix_len": "64", "iface": "", "enable_ndppd": "false"}
    elif cur is not None and line.startswith("    "):
        if ":" in stripped:
            k, v = stripped.split(":", 1)
            cur[k.strip()] = v.strip()
    elif not line.startswith(" "):
        if cur:
            entry_li.append(cur)
            cur = None
if cur:
    entry_li.append(cur)

ndppd_block_li = []
for item in entry_li:
    prefix_str = item.get("prefix", "")
    plen = int(item.get("prefix_len", "64"))
    iface = item.get("iface", "")
    if not prefix_str:
        continue
    net = ipaddress.IPv6Network(f"{prefix_str}/{plen}", strict=False)
    subprocess.run(["ip", "-6", "route", "replace", "local", str(net), "dev", "lo"], check=True)
    if item.get("enable_ndppd", "false").lower() == "true" and iface:
        ndppd_block_li.append(f"proxy {iface} {{\n  router yes\n  timeout 500\n  ttl 30000\n  rule {net} {{\n    static\n  }}\n}}\n")

if ndppd_block_li:
    ndppd_path.write_text("\n".join(ndppd_block_li), encoding="utf-8")
elif ndppd_path.exists():
    ndppd_path.unlink()
PY
    '';
  };

  systemd.services.anydb-ndppd = {
    description = "AnyDB IPv6 NDP Proxy Daemon";
    after = ["anydb-ipv6-local-route.service"];
    requires = ["anydb-ipv6-local-route.service"];
    wantedBy = ["multi-user.target"];
    unitConfig = {
      ConditionPathExists = ndppdConf;
    };
    serviceConfig = {
      Type = "simple";
      ExecStart = "${pkgs.ndppd}/bin/ndppd -c ${ndppdConf}";
      Restart = "on-failure";
      RestartSec = "5s";
    };
  };
}
