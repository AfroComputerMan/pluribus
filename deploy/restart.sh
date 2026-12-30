#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
state="$HOME/.local/share/pluribus"
ts="$state/tailscale"
socket="$ts/tailscaled.sock"
fail() { echo "$1" >&2; exit 1; }
case "${1:-}" in ''|ensure) ;; *) fail "Usage: restart.sh [ensure]" ;; esac
[[ -s "$ts/tailscaled.state" ]] || fail "Missing dedicated Tailscale state. Enrol the node first."
exec 9>"$state/restart.lock"
flock -n 9 || fail "Another restart is in progress."

unset PORT CLIENT_ORIGIN FACTORY_PATH DEFINITION_PATH CONNECTOR_DIR SERVER_URL GITHUB_APP_REPOSITORY FACTORY_WRITES
while IFS='=' read -r key value || [[ -n "$key" ]]; do
  case "$key" in
    PORT|CLIENT_ORIGIN|FACTORY_PATH|DEFINITION_PATH|CONNECTOR_DIR|GITHUB_APP_REPOSITORY|FACTORY_WRITES) export "$key=$value" ;;
    ''|'#'*) ;;
    *) fail "Unexpected setting in service.env." ;;
  esac
done < "$state/config/service.env"
[[ ${PORT:-} =~ ^[1-9][0-9]{0,4}$ ]] && ((PORT <= 65535)) || fail "Invalid PORT."
[[ ${FACTORY_PATH:-} == /* && ${DEFINITION_PATH:-} == /* && -d "$FACTORY_PATH" && -d "$DEFINITION_PATH" ]] || fail "Check the two factory directories."
[[ ${CLIENT_ORIGIN:-} == https://* ]] || fail "Expected an HTTPS origin."
target="http://127.0.0.1:$PORT"
node() { tailscale --socket="$socket" "$@" 2>/dev/null; }
serving() { curl --noproxy '*' --max-time 2 -fs "$target/manifest.webmanifest" | jq -e '.display=="standalone"' >/dev/null; }
if [[ ${1:-} == ensure ]] && serving && node status --json | jq -e '.BackendState == "Running"' >/dev/null; then exit 0; fi
if ! node status --json >/dev/null; then
  if grep -Fq " $socket" /proc/net/unix; then fail "Dedicated daemon is busy or unavailable."; fi
  setsid nohup tailscaled --tun=userspace-networking --statedir="$ts" --socket="$socket" --port=0 \
    </dev/null >>"$ts/daemon.log" 2>&1 9>&- &
fi
for n in {1..60}; do
  if node status --json | jq -e --arg url "${CLIENT_ORIGIN:-}" \
    '.BackendState == "Running" and ("https://" + (.Self.DNSName | rtrimstr(".")) == $url)' >/dev/null; then
    break
  fi
  ((n < 60)) || fail "Check the dedicated node login and CLIENT_ORIGIN."
  sleep 0.5
done
node serve status --json | jq -e --arg host "${CLIENT_ORIGIN#https://}:443" --arg url "$target" \
  '.Web[$host].Handlers["/"].Proxy | rtrimstr("/") == $url' >/dev/null || fail "Check dedicated Serve mapping and CLIENT_ORIGIN."

bun -e 'import { shell } from "./apps/web/shell"; await shell()' >/dev/null
python3 - "$state/web.pid" <<'PY'
import os, select, signal, sys
from pathlib import Path
file = Path(sys.argv[1])
if not file.exists():
    sys.exit(0)
raw = file.read_text().strip()
if not raw.isdecimal() or int(raw) < 2:
    sys.exit("Invalid web.pid")
try:
    fd = os.pidfd_open(int(raw))
except ProcessLookupError:
    sys.exit(0)
proc = Path("/proc") / raw
args = (proc / "cmdline").read_bytes().split(b"\0")
if len(args) < 2 or not args[1].endswith(b"/apps/server/main.ts"):
    sys.exit(0)
env = (proc / "environ").read_bytes().split(b"\0")
if (proc.stat().st_uid != os.getuid() or (proc / "exe").resolve().name != "bun"
    or (proc / "cwd").resolve() != Path.cwd()
    or Path(os.fsdecode(args[1])).resolve() != Path("apps/server/main.ts").resolve()
    or b"MODE=combined" not in env
    or any(os.fsencode(key + "=" + os.environ[key]) not in env for key in ("PORT", "FACTORY_PATH"))):
    sys.exit("Refusing to stop an unrelated process. Verify web.pid.")
signal.pidfd_send_signal(fd, signal.SIGTERM)
if not select.select([fd], [], [], 15)[0]:
    sys.exit("Web process did not exit.")
PY

setsid nohup bin/pluribus </dev/null >>"$state/web.log" 2>&1 9>&- &
pid=$!
echo "$pid" > "$state/web.pid"
for _ in {1..60}; do
  kill -0 "$pid" 2>/dev/null || fail "Web process exited. Check the private web log."
  if serving; then
    echo "Pluribus is serving the app on loopback."
    exit 0
  fi
  sleep 0.5
done
fail "No manifest response. Check the private web log."
