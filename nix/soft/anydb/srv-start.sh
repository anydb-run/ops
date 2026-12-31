set -euo pipefail
# Resolve once. The daemon opens individual role files at different times.
version=$(cd /etc/anydb && current_srv_config)
exec /opt/bin/anydbd --conf-dir "/etc/anydb/$version"
