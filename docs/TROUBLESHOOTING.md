# Troubleshooting

Each section gives the symptom, the likely cause, and a check command. Start with
`ax doctor`; it covers the bridge, token and service in one pass.

```sh
ax doctor; echo "exit=$?"
ax doctor --fix-commands          # add copy-paste remediation for the current state
```

`--fix-commands` only prints commands; it never executes them. Commands marked `adb`
need a PC with USB debugging (Termux alone cannot run them), while `device` commands
run where ax runs (Termux on the phone, or a PC after `adb forward`). Review every
command first: `settings put secure enabled_accessibility_services` replaces the whole
enabled list, and the generated output never contains the real token (it uses the
`<token>` placeholder — keep the quotes and replace it).

CLI exit codes: `1` device/op error, `2` usage, `3` bridge unreachable/service off,
`4` timeout, `5` assertion failed ([PROTOCOL §5](PROTOCOL.md#5-cli)).

## Bridge unreachable

Symptom: every command fails with `unreachable`; `ax status` exits `3`.

Cause: the accessibility service is off, so its HTTP server is not running, or `AX_URL`
points somewhere else.

```sh
ax status; echo "exit=$?"
curl -sS -m 3 http://127.0.0.1:9318/health
echo "AX_URL=${AX_URL:-<unset>}"
```

If `curl` gets connection refused, enable the service
([SETUP](SETUP.md#enabling-the-service)). If `AX_URL` is set to a non-default value,
unset it or fix it.

## Port 9318 busy

Symptom: connection refused, or a non-JSON / `404` response from `/health` while the
service looks enabled.

Cause: another process owns the port, or the bridge is a different build.

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9318/health
grep -i ':2466' /proc/net/tcp /proc/net/tcp6 2>/dev/null
```

`9318` is hex `0x2466`. A `404`/HTML/`bad_response` means something else is listening;
stop that process or run the bridge on its fixed port. `401` means axbridge is listening
but the token is wrong — see the next section. `axbridge` does not fall back to another
port.

## 401 unauthorized

Symptom: `bridge rejected the token` with `code:"unauthorized"`.

```sh
stat -c '%a %n' ~/.config/axui/config.json     # expect 600
jq -r '.token // "<none>"' ~/.config/axui/config.json
echo "AX_TOKEN=${AX_TOKEN:-<unset>}"
```

Re-pair with the token shown in the app:

```sh
ax pair <token-from-app>
```

`AX_TOKEN` overrides the file; an empty or stale `AX_TOKEN` produces exactly this error.

## Service turned off or revoked

Symptom: `ax status` exits `3`, but the accessibility toggle looks on.

Causes: the system revoked the service after a reboot or crash, an OEM killed the app, or
the app was force-stopped. The server is started in `onServiceConnected`, so no service
means no port.

```sh
ax status; echo "exit=$?"
curl -sS -m 3 http://127.0.0.1:9318/health
```

Exit `3` / connection refused confirms the server is gone. Toggle the service off and on
again in Settings → Accessibility, then re-check. On MIUI also see
[MIUI killing the service](#miui-killing-the-service).

## `stale_key` loops

Symptom: actions retry and fail with `code:"stale_key"`, or a `--timeout` click never
converges.

Cause: the tree changes between the dump and the action (animations, live lists,
async loading), or the selector matches a node that is replaced each frame.

```sh
ax inspect --full --json | jq 'del(.ts)' > /tmp/ax-a.json
sleep 1
ax inspect --full --json | jq 'del(.ts)' > /tmp/ax-b.json
diff -u /tmp/ax-a.json /tmp/ax-b.json | head -40
```

If the diff is large, wait for the screen to settle (`waitFor` on a stable element) before
acting. Prefer stable `id` selectors and let the client's single retry (`re-dump,
re-locate by id/text/bounds`) resolve one-off races.

## Clicks do nothing

Symptom: `ax act click` exits `0`, `acted.byCoord` is set or the wrong element reacts, but
the app state does not change.

Causes:

- The matched node is not clickable; the fallback taps its centre, which may hit an
  overlay or a non-interactive child.
- The clickable element is a parent/sibling, not the matched node.
- A coordinate click landed on the wrong pixel after rotation or a scaled screen.

```sh
ax inspect --query OK --json
ax inspect --full --all --interactive --json
ax inspect --full --json | jq '.rotation, .screen'
```

`ax act click --text OK` targets a node action on the nearest clickable self-or-ancestor;
`ax act click --at X,Y` is a raw tap and always hits that pixel. If node clicks fail, inspect
the tree for the clickable ancestor and select it directly with `--node`, `--sid`, `--cls`,
or `--id`. Selector targets re-dump every 120 ms until `--timeout`, so a delayed screen is
not mistaken for a missing node.

## Screenshot unsupported

Symptom: `ax screenshot` fails with `code:"unsupported"` (or an empty result).

Cause: screenshots need Android 11+ (API 30) and the accessibility service's
screenshot capability. It is best effort.

```sh
getprop ro.build.version.sdk
ax screenshot -o /tmp/ax-shot.png; echo "exit=$?"; ls -l /tmp/ax-shot.png 2>/dev/null
```

On API < 30 there is no supported path. On API 30+ a failure is a device/service
limitation, not a CLI problem — use `ax inspect --full` for inspection instead.

## `ax apps` lists nothing

Symptom: `ax apps` returns an empty or very short list.

Cause: on Android 11+ package visibility filters installed apps; only packages the bridge
declares in its manifest `<queries>` (or all packages, if permitted) are returned.

```sh
ax apps
ax open com.example.app        # direct package launch still works
```

Use `ax open <pkg>` with a known package name; the app list is a convenience, not
required for automation.

## MIUI killing the service

Symptom: the bridge works, then stops after the screen is locked, the app is swiped away,
or a reboot.

Cause: OEM battery management freezes or kills the app, taking the accessibility service
(and its server) down.

```sh
ax status; echo "exit=$?"
ax watch --count 1        # a new `hello` means the service restarted
```

Fix: battery saver → *No restrictions* for axbridge, enable autostart, and re-enable the
service after reboot ([SETUP](SETUP.md#miui--android-12-and-aggressive-oems)). A listening
port is the proof the service is alive.

## Reading `/events`

`/events` is a ring buffer of the last 200 events (`ui`, `app`, `log`, `hello`), `since`
is exclusive, and `wait` holds the connection for up to 25 s when nothing is new.
`ax watch` is the friendly wrapper.

```sh
TOKEN=$(jq -r .token ~/.config/axui/config.json)
curl -sN -H "x-ax-token: $TOKEN" \
  'http://127.0.0.1:9318/events?since=0&wait=5000'
```

Expected shape: `{"events":[...],"next":<last id>}`. Use `next` as the following `since`
to stream without gaps. `ui` events are coalesced to at most one per 250 ms; an empty
batch with `wait` elapsed is normal.

```sh
ax watch --interval 400 --count 5
ax watch --json
```

A `hello` event means the service just connected; if you see one repeatedly, the service
is being restarted (see [MIUI killing the service](#miui-killing-the-service)).

## Useful one-liners

```sh
ax doctor                                   # overall health
ax status                                   # /health JSON-ish summary
ax inspect --full --depth 3                           # is the tree readable?
ax inspect --query "Any" --json                 # selector sanity check
curl -sS http://127.0.0.1:9318/            # bridge name + version + ops
```
