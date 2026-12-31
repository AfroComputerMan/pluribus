# Host Pluribus on Tailscale

Run the combined app as the Linux user who owns the factory login. Bun listens
on `127.0.0.1:4310`. [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
terminates HTTPS on a dedicated port and forwards both the web app and its
WebSocket. This keeps the machine's existing HTTPS root available to its owner.

For a container without systemd, use the [dedicated userspace node](#container-without-systemd) below instead of the host instructions.

## Check the host

Use a host with a systemd user manager, Bun 1.5, Git, curl, jq and an enrolled
Tailscale client. The operator needs permission to manage Serve. Check that
MagicDNS and HTTPS are enabled and that tailnet policy allows only the intended
devices to reach this service. Tailscale HTTPS certificates put the machine's
DNS name in public certificate transparency logs.

```sh
tailscale serve status
tailscale funnel status
ss -ltn
loginctl show-user "$USER" -p Linger
```

Stop if HTTPS port 8443 is already configured or in use, or loopback 4310 is
occupied. Choose unused ports and substitute them throughout. Avoid mounting
under a path on a shared origin. The manifest, service worker and socket all
use the origin root. Leave existing routes in place.

## Install from a reviewed checkout

Run from the source checkout. Use a new installation directory and a new
service environment file. The script below copies the committed revision and
leaves local edits behind.

```bash
set -euo pipefail
umask 077
app="$HOME/.local/opt/pluribus"
config="$HOME/.config/pluribus"
mkdir -p "$HOME/.local/opt" "$HOME/.config/systemd/user" "$config"
mkdir "$app"
git archive HEAD | tar -x -C "$app"
git rev-parse HEAD > "$app/revision"
(cd "$app" && bun install --frozen-lockfile)
host=$(tailscale status --json | jq -er '.Self.DNSName | rtrimstr(".") | select(length > 0)')
(set -C; printf 'PORT=4310\nCLIENT_ORIGIN=https://%s:8443\n' "$host" > "$config/service.env")
ln -s "$app/deploy/pluribus.service" "$HOME/.config/systemd/user/pluribus.service"
systemctl --user daemon-reload
```

The default is the sample. For a live source, add the following entries to
`~/.config/pluribus/service.env` with your own absolute paths. systemd reads
literal values here. Keep credentials in each CLI's existing login store.
Check the unit's PATH against `command -v bun git gh t3` and include the
`claude` binary if using manual scoring. Set an absolute `PATH` in the file
if needed.

```ini
FACTORY_PATH=/path/to/checkout/factory
DEFINITION_PATH=/path/to/external/definition
```

Start the [user service](../deploy/pluribus.service) and check loopback first.

```sh
systemctl --user enable --now pluribus.service
systemctl --user status pluribus.service
curl -fsS http://127.0.0.1:4310/manifest.webmanifest | jq -e '.display == "standalone"'
```

The unit restarts after a failure. If `Linger=no` and the service must survive
logout and start at boot, an administrator can run
`sudo loginctl enable-linger "$USER"`. This affects every service of that user.

## Enable private HTTPS and pair

Recheck the chosen port immediately before making this change. Use Serve only.
The `--bg` mapping persists across restarts.

```sh
tailscale serve status
tailscale serve --bg --https=8443 http://127.0.0.1:4310
tailscale serve status
systemctl --user reload pluribus.service
journalctl --user -u pluribus.service -n 12 --no-pager
```

Use the HTTPS URL shown by Serve from a device on the tailnet. Install through
the browser's **Install app** or **Add to Home Screen** action, then open
the installed app. The journal names the pairing file. Read it privately
on the host and enter its code within five minutes. Reload the unit for a new
code per device. Verify that Home shows the expected factory and a data age.
Revoke lost devices under Factory settings.

## Follow GitHub

Optional. With these settings Pluribus receives GitHub's webhooks and moves its
[work items](technical.md#github-connector) with the issues of the repositories
added from Home. Without `GITHUB_WEBHOOK_URL` it does none of this. Add them to
the service environment file and restart.

```ini
GITHUB_WEBHOOK_URL=https://hooks.example/webhooks/github
GITHUB_LABEL_REPOS=owner/repo,owner/other
GITHUB_WEBHOOK_SECRET=
```

- `GITHUB_WEBHOOK_URL` is the public HTTPS address GitHub posts to. Route only
  `/webhooks/github` to the server. Serve alone is private, so GitHub can't
  reach it.
- `GITHUB_LABEL_REPOS` names the repositories whose labels Pluribus may write.
  Leave out every repository where another factory sets the same labels, or the
  two will undo each other. Empty means it only reads.
- `GITHUB_WEBHOOK_SECRET` is only for an App registered before these settings.
  On GitHub, give that App the webhook address, a secret, the
  [permissions and events](../README.md#connect-an-existing-factory) of a new one, and accept
  them on the installation. An App registered later gets its secret by itself.

## Update and roll back

From the reviewed source checkout, stage and test the next revision before
interrupting the service. The commands reserve one rollback copy. Archive any
existing rollback copy privately first. The data backup includes access state.

```bash
set -euo pipefail
umask 077
app="$HOME/.local/opt/pluribus"
data="$HOME/.local/share/pluribus"
test ! -e "$app.previous"
test ! -e "$data.previous"
mkdir "$app.next"
git archive HEAD | tar -x -C "$app.next"
git rev-parse HEAD > "$app.next/revision"
(cd "$app.next" && bun install --frozen-lockfile && bun test apps packages)
systemctl --user stop pluribus.service
cp -a "$data" "$data.previous"
mv "$app" "$app.previous"
mv "$app.next" "$app"
systemctl --user daemon-reload
systemctl --user start pluribus.service
curl --retry 5 --retry-connrefused -fsS http://127.0.0.1:4310/manifest.webmanifest
```

Reopen the installed app and verify a live run. To roll back the application,
keep the current data if the earlier revision can read it.

```bash
set -e
app="$HOME/.local/opt/pluribus"
test -d "$app.previous"
test ! -e "$app.failed"
systemctl --user stop pluribus.service
mv "$app" "$app.failed"
mv "$app.previous" "$app"
systemctl --user daemon-reload
systemctl --user start pluribus.service
```

If an incompatible migration requires restoring the backup, take down the
Serve route first. Stop the unit, move `~/.local/share/pluribus` aside, restore
the sibling `pluribus.previous` directory under the original name, and start
the unit. The backup predates subsequent changes, including device revocations.
Review paired devices locally before re-enabling Serve.

## Undo hosting

Confirm Serve still maps this port exclusively to Pluribus. Remove just that
mapping, stop the unit and remove its link. The checkout, configuration and
SQLite data remain private on disk.

```sh
tailscale serve status
tailscale serve --https=8443 off
tailscale serve status
systemctl --user disable --now pluribus.service
unlink "$HOME/.config/systemd/user/pluribus.service"
systemctl --user daemon-reload
```

Only if this install enabled lingering and no other service relies on it,
undo that change with `sudo loginctl disable-linger "$USER"`.

## Container without systemd

### Restart an existing installation

Run from the same reviewed checkout as the running web app. Keep the
private `~/.local/share/pluribus` directory on persistent storage. It contains
the userspace node identity, Serve state, web PID, logs, pairing files and
database. Keep credentials out of this repo and the environment file.

Save these four literal, unquoted lines in
`~/.local/share/pluribus/config/service.env`, replacing the example values.
Use absolute paths, the dedicated node's HTTPS origin without a trailing
slash and the same loopback port as its existing Serve mapping.

```ini
PORT=4310
CLIENT_ORIGIN=https://device.example
FACTORY_PATH=/path/to/checkout/factory
DEFINITION_PATH=/path/to/external/definition
```

```sh
chmod 600 "$HOME/.local/share/pluribus/config/service.env"
bun install --frozen-lockfile
deploy/restart.sh
```

For custom connectors, optionally set `CONNECTOR_DIR` in the same file to
the absolute path of a separate, writable definition directory outside the
project checkout. Keep this directory private.

Factory writes are disabled by default. Only an operator setting
`FACTORY_WRITES=1` in the private service environment enables the explicit
Send answer and Create issue actions. Keep it unset for a read-only factory.
A queued issue can start an agent. The existing factory bot login must
be valid. Pluribus does not renew that login.

The [restart script](../deploy/restart.sh) needs Linux procfs, Python 3 with
pidfd support, Bash, flock, setsid, nohup, jq, curl, Bun and the Tailscale
binaries. It reuses the dedicated daemon or starts it from saved state if
absent. It checks the saved DNS name and HTTPS route before replacing the
web process. It does not set up new routes or change the host daemon. A
successful restart checks the manifest on loopback. Confirm that the installed
app reconnects on the tailnet. Run the command again after a container restart
or code update. There is no automatic startup or crash supervisor.

If the script rejects a PID, inspect `web.pid` against the running processes.
The checkout, port and factory path must match the running process.
Only after confirming the original web process is gone, move the stale PID
file aside. For a node or route error, inspect the dedicated socket with the
status commands below. Check `web.log` and `tailscale/daemon.log` privately.
To roll back code, restore the previous reviewed revision in the same
checkout and repeat the install and restart commands. Leave the live node
state in place.

### Optional automatic startup

The smallest startup integration is one command in the container manager's
post-start hook. Run it as the same user after the persistent home, checkout
and network are available. Use the absolute path to this checkout. Leave
the existing entrypoint and other services alone.

```sh
/path/to/checkout/deploy/restart.sh
```

This hook is an operator setting and is off by default. Remove that one command
to disable it again. A process started with `nohup` alone cannot survive a
container restart.

A scheduler that already runs on the host can call `deploy/restart.sh ensure`
instead. It exits at once while the app and its Tailscale node are up, and
starts them when either is down.

### First enrolment only

Use a separate userspace node if the host daemon is unavailable. This
example assumes an unused loopback port and a new node with no Serve routes.
Run from the checkout with the factory and definition paths already exported.
Keep the node state private. Reuse that directory after a container restart.

```bash
umask 077
state="$HOME/.local/share/pluribus"
ts="$state/tailscale"
mkdir -p "$ts"
setsid nohup tailscaled --tun=userspace-networking --statedir="$ts" --socket="$ts/tailscaled.sock" --port=0 >"$ts/daemon.log" 2>&1 </dev/null &
```

Once the socket is ready, complete the interactive sign-in and check the routes.

```bash
tailscale --socket="$ts/tailscaled.sock" up --hostname=pluribus --accept-dns=false
tailscale --socket="$ts/tailscaled.sock" serve status
```

Use port 443 only on this dedicated node.

```bash
host=$(tailscale --socket="$ts/tailscaled.sock" status --json | jq -er '.Self.DNSName | rtrimstr(".")')
export CLIENT_ORIGIN="https://$host" PORT=4310
setsid nohup bin/pluribus >"$state/web.log" 2>&1 </dev/null &
echo "$!" >"$state/web.pid"
curl --retry 5 --retry-connrefused -fsS http://127.0.0.1:4310/manifest.webmanifest
tailscale --socket="$ts/tailscaled.sock" serve --bg --https=443 http://127.0.0.1:4310
```

The web log names the pairing file. Send SIGHUP to the recorded web PID for a
new code. These processes last for the container session. To withdraw the
preview, run `tailscale --socket="$ts/tailscaled.sock" serve --https=443 off`
and stop the web process after confirming its PID.
