# A single static uplink may need a unicast hint after multicast failure.
set -u

uplink_ready() {
  local dst via gw key iface proto origin mac
  local routes
  routes=$(ip -6 route show default) || return 1
  [[ -n $routes && $routes != *$'\n'* ]] || return 1
  read -r dst via gw key iface proto origin _ <<< "$routes"
  [[ $dst == default && $via == via && $gw == "$GATEWAY" && $key == dev &&
    $proto == proto && $origin == static ]] || return 1
  read -r mac 2>/dev/null < "/sys/class/net/$iface/address" || return 1
  [[ $mac == "$UPLINK_MAC" ]] || return 1
  local scope
  for scope in link global; do
    [[ -n $(ip -6 -o addr show dev "$iface" scope "$scope" -tentative -dadfailed -deprecated) ]] || return 1
  done
  dev=$iface
}

neighbor() {
  ip -6 neigh show to "$GATEWAY" dev "$dev"
}

for ((i=0; i<12; ++i)); do
  uplink_ready && break
  sleep 1
done
if [[ -z ${dev:-} ]]; then echo "No matching static uplink, skipping"; exit 0; fi

# Skip known mappings. Echo replies may be filtered.
entry=$(neighbor) || exit 0
if [[ -z $entry ]]; then
  ping -6 -I "$dev" -c 1 -W 1 "$GATEWAY" >/dev/null 2>&1 || :
  entry=$(neighbor) || exit 0
fi
case "$entry" in
  *lladdr*) exit 0 ;;
  *FAILED*) ;;
  *INCOMPLETE*)
    # A busy interface may immediately start a new lookup after FAILED.
    failed=0
    while read -r target state; do
      [[ $target == "$GATEWAY" ]] || continue
      [[ $state != *lladdr* ]] || exit 0
      [[ $state == *FAILED* ]] || continue
      failed=1
      break
    done < <(timeout 6 ip -6 monitor neigh dev "$dev")
    if (( ! failed )) && [[ $(neighbor) != *FAILED* ]]; then
      echo "No confirmed failure on $dev, keeping normal discovery"
      exit 0
    fi
    ;;
  *) exit 0 ;;
esac
# Recheck immediately before the change. Netlink does not offer compare-and-swap.
previous=$dev
uplink_ready && [[ $dev == "$previous" ]] || exit 0
entry=$(neighbor) || exit 0
case "$entry" in
  *lladdr*) exit 0 ;;
  *INCOMPLETE*|*FAILED*) ;;
  *) exit 0 ;;
esac
echo "Multicast discovery failed on $dev, requesting unicast verification"
if ! ip -6 neigh change "$GATEWAY" dev "$dev" lladdr "$ROUTER_MAC" nud probe router; then
  echo "Probe unavailable, keeping normal discovery" >&2
  exit 0
fi
for ((i=0; i<20; ++i)); do
  case "$(neighbor)" in
    *REACHABLE*) echo "Router confirmed on $dev"; exit 0 ;;
    *FAILED*|"") break ;;
  esac
  sleep 0.2
done
echo "Router unconfirmed, check IPv6 connectivity" >&2
