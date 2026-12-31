{
  pkgs,
  lib,
  ...
}: let
  ipCfgPath = "/etc/anydb/mail/ip.nt";
  ndppdConf = "/run/anydb-ndppd/ndppd.conf";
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
      # Keep ndppd.conf outside /run/anydb so srv.nix RuntimeDirectory cleanup cannot remove it.
      RuntimeDirectory = "anydb-ndppd";
      RuntimeDirectoryMode = "0750";
      RuntimeDirectoryPreserve = "yes";
    };
    script = ''
      set -euo pipefail
      python3 - "${ipCfgPath}" "${ndppdConf}" <<'PY'
import ipaddress, os, pathlib, re, subprocess, sys, tempfile

cfg_path = pathlib.Path(sys.argv[1])
ndppd_path = pathlib.Path(sys.argv[2])
text = cfg_path.read_text(encoding="utf-8")
IFACE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$")

section = ""
cur = None
item_indent = 0
entry_li = []
for raw in text.splitlines():
    stripped = raw.strip()
    # Match config.rs: only whole-line '#' comments are ignored; values are kept verbatim.
    if not stripped or stripped.startswith("#"):
        continue
    indent = len(raw) - len(raw.lstrip())
    if indent == 0:
        if cur is not None:
            entry_li.append(cur)
            cur = None
        if ":" not in stripped:
            raise ValueError(f"expected key: value in ip.nt: {stripped}")
        k, v = stripped.split(":", 1)
        section = k.strip()
        if section == "ipv6_prefix_li" and v.strip():
            raise ValueError(f"ipv6_prefix_li expects block list, got inline value: {v.strip()}")
        continue
    if section != "ipv6_prefix_li":
        continue
    if stripped.startswith("- "):
        if cur is not None:
            entry_li.append(cur)
        item_rest = stripped[2:]
        if ":" not in item_rest:
            raise ValueError(f"prefix item expects prefix: value: {stripped}")
        k, v = item_rest.split(":", 1)
        if k.strip() != "prefix":
            raise ValueError(f"prefix item must start with prefix: {stripped}")
        item_indent = indent
        cur = {"prefix": v.strip(), "prefix_len": "64", "iface": "", "enable_ndppd": "false"}
    elif cur is not None and indent > item_indent:
        if ":" not in stripped:
            raise ValueError(f"prefix attribute expects key: value: {stripped}")
        k, v = stripped.split(":", 1)
        cur[k.strip()] = v.strip()
    else:
        raise ValueError(f"unexpected indented line in ipv6_prefix_li: {stripped}")
if cur is not None:
    entry_li.append(cur)

ndppd_block_li = []
for item in entry_li:
    prefix_str = item.get("prefix", "").strip()
    if not prefix_str:
        raise ValueError("empty IPv6 prefix in ip.nt")
    plen_raw = item.get("prefix_len", "64").strip()
    if not plen_raw.isascii() or not plen_raw.isdigit():
        raise ValueError(f"invalid prefix_len: {plen_raw}")
    plen = int(plen_raw)
    if plen != 64:
        raise ValueError(f"only /64 IPv6 prefixes are supported, got /{plen}")
    iface = item.get("iface", "").strip()
    # Match config.rs: bare shorthand prefixes expand with a trailing ::.
    if "::" in prefix_str or prefix_str.count(":") == 7:
        prefix_norm = prefix_str
    else:
        prefix_norm = prefix_str + "::"
    addr = ipaddress.IPv6Address(prefix_norm)
    net = ipaddress.IPv6Network(f"{addr}/64", strict=False)
    subprocess.run(["ip", "-6", "route", "replace", "local", str(net), "dev", "lo"], check=True)
    enable_raw = item.get("enable_ndppd", "false").strip()
    if enable_raw == "true":
        if not iface:
            raise ValueError("enable_ndppd requires non-empty iface")
        if not IFACE_RE.fullmatch(iface):
            raise ValueError(f"invalid iface name: {iface}")
        ndppd_block_li.append(f"proxy {iface} {{\n  router yes\n  timeout 500\n  ttl 30000\n  rule {net} {{\n    static\n  }}\n}}\n")
    elif enable_raw != "false":
        raise ValueError(f"invalid enable_ndppd value: {enable_raw}")

if ndppd_block_li:
    body = "\n".join(ndppd_block_li)
    tmp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=ndppd_path.parent,
            prefix=".ndppd.conf.",
            delete=False,
        ) as tmp:
            tmp_name = tmp.name
            tmp.write(body)
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o640)
        os.replace(tmp_name, ndppd_path)
    except Exception:
        if tmp_name and os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise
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
