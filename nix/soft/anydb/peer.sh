# Atomically replace AnyDB peer IPv4/IPv6 named sets via nftables.
set -euo pipefail
set -f

valid_v4() {
  local item=$1 addr prefix octet octets=()
  if [[ $item == */* ]]; then
    addr=${item%%/*}
    prefix=${item#*/}
    [[ $prefix =~ ^(0|[1-9][0-9]?)$ ]] && ((10#$prefix <= 32)) || return 1
  else
    addr=$item
  fi
  [[ $addr =~ ^[0-9]+(\.[0-9]+){3}$ ]] || return 1
  IFS=. read -r -a octets <<<"$addr"
  ((${#octets[@]} == 4)) || return 1
  for octet in "${octets[@]}"; do
    [[ $octet =~ ^(0|[1-9][0-9]{0,2})$ ]] && ((10#$octet <= 255)) || return 1
  done
}

valid_v6() {
  local item=$1 addr prefix left right part group groups=() count=0
  if [[ $item == */* ]]; then
    addr=${item%%/*}
    prefix=${item#*/}
    [[ $prefix =~ ^(0|[1-9][0-9]{0,2})$ ]] && ((10#$prefix <= 128)) || return 1
  else
    addr=$item
  fi
  [[ $addr == *:* && $addr =~ ^[0-9a-fA-F:]+$ ]] || return 1
  [[ $addr != *:::* ]] || return 1
  if [[ $addr == *::* ]]; then
    left=${addr%%::*}
    right=${addr#*::}
    [[ $right != *::* ]] || return 1
    for part in "$left" "$right"; do
      [[ -z $part ]] && continue
      [[ $part != :* && $part != *: ]] || return 1
      IFS=: read -r -a groups <<<"$part"
      for group in "${groups[@]}"; do
        [[ $group =~ ^[0-9a-fA-F]{1,4}$ ]] || return 1
        count=$((count + 1))
      done
    done
    ((count < 8)) || return 1
  else
    [[ $addr != :* && $addr != *: ]] || return 1
    IFS=: read -r -a groups <<<"$addr"
    ((${#groups[@]} == 8)) || return 1
    for group in "${groups[@]}"; do
      [[ $group =~ ^[0-9a-fA-F]{1,4}$ ]] || return 1
    done
  fi
}

format_set_elems() {
  local kind=$1 items=$2 item out=""
  for item in $items; do
    case $kind in
      v4)
        valid_v4 "$item" || exit 1
        ;;
      v6)
        valid_v6 "$item" || exit 1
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
