set -euo pipefail
umask 077
test "$(hostname)" = "$1"
name=$2
unit=ops-$name
bin=/opt/$name
etc=/etc/$unit
exec 9>"/run/lock/$unit.lock"
flock -n 9
stage=$(mktemp -d "/opt/.$unit.XXXXXXXX")
rollback=0
active=0
backup=
restore() {
  if [ -e "$1" ]; then mv -f "$1" "$2"; else rm -f "$2"; fi
}
startCheck() {
  local invocation
  systemctl start "$target"
  systemctl is-active --quiet "$target"
  if [ "$mode" = simple ]; then
    # A simple unit may report active before the runtime has loaded the bundle.
    invocation=$(systemctl show -p InvocationID --value "$target")
    test -n "$invocation"
    sleep 3
    systemctl is-active --quiet "$target"
    test "$invocation" = "$(systemctl show -p InvocationID --value "$target")"
  fi
}
modeEnsure() {
  test ! -L "$1"
  if [ -e "$1" ]; then
    test -f "$1"
    chmod "$2" "$1"
  fi
}
cleanup() {
  local status=$?
  trap - EXIT
  if (( rollback )); then
    # Keep the backups for manual recovery if restoration itself fails.
    systemctl stop "$target"
    if [ -n "$backup" ]; then
      restore "$backup/config.json" "$etc/config.json"
      restore "$stage/.previous" "$bin/$name.js"
    fi
    if (( active )); then systemctl start "$target"; fi
  fi
  if [ -n "$backup" ]; then rm -rf "$backup"; fi
  rm -rf "$stage"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
IFS= read -r settings
printf '%s' "$settings" > "$stage/config.json"
unset settings
cat > "$stage/$name.js"
test "$(stat -c %s "$stage/$name.js")" = "$4"
chmod 0755 "$stage"
chmod 0644 "$stage/$name.js"
systemd-run --quiet --collect --wait --pipe --service-type=oneshot \
  -E BUN_CONFIG_HTTP_IDLE_TIMEOUT=15 -p DynamicUser=yes -p ProtectSystem=strict -p PrivateTmp=yes \
  -p ProtectHome=yes -p NoNewPrivileges=yes -p TimeoutStartSec=60 \
  -p "LoadCredential=config.json:$stage/config.json" \
  /opt/mise/installs/bun/latest/bin/bun "$stage/$name.js" --check
if [ "$3" = check ]; then exit 0; fi
mode=$(systemctl show -p Type --value "$unit.service")
test "$(systemctl show -p LoadState --value "$unit.service")" = loaded
case "$mode" in
  oneshot) target=$unit.timer ;;
  simple) target=$unit.service ;;
  *) exit 1 ;;
esac
if [ "$mode" = oneshot ]; then
  systemctl is-active --quiet "$target"
  active=1
else
  # Restart=always can leave a healthy daemon waiting in activating/auto-restart.
  state=$(systemctl show -p ActiveState --value "$target")
  case "$state" in
    active|activating|reloading) active=1 ;;
    inactive|failed) ;;
    *) exit 1 ;;
  esac
fi
install -d -m 0755 "$bin"
install -d -m 0700 "$etc"
modeEnsure "$etc/config.json" 0600
modeEnsure "$bin/$name.js" 0644
config_changed=0
code_changed=0
cmp -s "$stage/config.json" "$etc/config.json" || config_changed=1
cmp -s "$stage/$name.js" "$bin/$name.js" || code_changed=1
if (( !config_changed && !code_changed )); then
  if (( !active )); then
    rollback=1
    startCheck
    rollback=0
  fi
  exit 0
fi

# Keep each backup on the target filesystem. No old credentials enter /opt.
backup=$(mktemp -d "$etc/.update.XXXXXXXX")
if [ -f "$etc/config.json" ]; then cp -p "$etc/config.json" "$backup/config.json"; fi
if [ -f "$bin/$name.js" ]; then cp -p "$bin/$name.js" "$stage/.previous"; fi
if (( config_changed )); then install -m 0600 "$stage/config.json" "$backup/next"; fi
rollback=1
systemctl stop "$target"
if [ "$mode" = oneshot ]; then
  # Stopping a timer does not stop a running tick. Let it finish its receipts.
  deadline=$((SECONDS + 60))
  while :; do
    state=$(systemctl show -p ActiveState --value "$unit.service")
    case "$state" in
      inactive|failed) break ;;
      activating|active|deactivating) ;;
      *) exit 1 ;;
    esac
    if (( SECONDS >= deadline )); then exit 1; fi
    sleep 1
  done
fi
if (( config_changed )); then mv -f "$backup/next" "$etc/config.json"; fi
if (( code_changed )); then mv -f "$stage/$name.js" "$bin/$name.js"; fi
startCheck
rollback=0
