# Replace only our filter chain, in one transaction per address family.
set -euo pipefail
set -f

apply() {
  local cmd=$1 peers=$2 ip port proto
  {
    echo '*filter'
    echo ':ANYDB_PEERS - [0:0]'
    for ip in $peers; do
      [[ $ip =~ ^[0-9a-fA-F:.]+$ ]] || exit 1
      for port in ${PORTS:-}; do
        [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || exit 1
        for proto in tcp udp; do
          echo "-A ANYDB_PEERS -s $ip -p $proto --dport $port -j ACCEPT"
        done
      done
    done
    echo COMMIT
  } | "$cmd-restore" --wait 5 --noflush
  if [[ -n $peers ]] && ! "$cmd" -w 5 -C INPUT -j ANYDB_PEERS 2>/dev/null; then
    "$cmd" -w 5 -I INPUT -j ANYDB_PEERS
  fi
}

apply iptables "${PEERS_V4:-}"
apply ip6tables "${PEERS_V6:-}"
