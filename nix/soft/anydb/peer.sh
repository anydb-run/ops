# Atomically replace AnyDB peer IPv4/IPv6 named sets via nftables.
set -euo pipefail
set -f

format_set_elems() {
  local kind=$1 items=$2 item out=""
  for item in $items; do
    case $kind in
      v4)
        [[ $item =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}(/[0-9]{1,2})?$ ]] || exit 1
        ;;
      v6)
        [[ $item == *:* && $item =~ ^[0-9a-fA-F:]+(/[0-9]{1,3})?$ ]] || exit 1
        ;;
      port)
        [[ $item =~ ^[1-9][0-9]{0,4}$ ]] && (( item <= 65535 )) || exit 1
        ;;
      *)
        exit 1
        ;;
    esac
    if [[ -n $out ]]; then
      out+=", $item"
    else
      out=$item
    fi
  done
  printf '%s' "$out"
}

v4_elems=$(format_set_elems v4 "${PEERS_V4:-}")
v6_elems=$(format_set_elems v6 "${PEERS_V6:-}")
port_elems=$(format_set_elems port "${PORTS:-}")

{
  echo 'table inet anydb_peers'
  echo 'delete table inet anydb_peers'
  echo 'table inet anydb_peers {'
  echo '  set peers_v4 {'
  echo '    type ipv4_addr'
  echo '    flags interval'
  echo '    auto-merge'
  if [[ -n $v4_elems ]]; then
    echo "    elements = { $v4_elems }"
  fi
  echo '  }'
  echo '  set peers_v6 {'
  echo '    type ipv6_addr'
  echo '    flags interval'
  echo '    auto-merge'
  if [[ -n $v6_elems ]]; then
    echo "    elements = { $v6_elems }"
  fi
  echo '  }'
  echo '  set ports {'
  echo '    type inet_service'
  if [[ -n $port_elems ]]; then
    echo "    elements = { $port_elems }"
  fi
  echo '  }'
  echo '  chain input {'
  echo '    type filter hook input priority filter - 10; policy accept;'
  echo '    ip saddr @peers_v4 tcp dport @ports meta mark set 0x616e6462 accept'
  echo '    ip saddr @peers_v4 udp dport @ports meta mark set 0x616e6462 accept'
  echo '    ip6 saddr @peers_v6 tcp dport @ports meta mark set 0x616e6462 accept'
  echo '    ip6 saddr @peers_v6 udp dport @ports meta mark set 0x616e6462 accept'
  echo '  }'
  echo '}'
} | nft -f -
