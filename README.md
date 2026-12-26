# ptys

Run terminal apps as long-lived server-side sessions; attach and detach from anywhere.

## Install

```sh
npm i -g @pty-server/ptys
```

ptys is currently in prerelease, so that command finds nothing yet. Until the first stable version, install
the prerelease explicitly:

```sh
npm i -g @pty-server/ptys@next
```

## Requirements

Node.js 24 or newer, on Linux.

This first release is developed and tested on Linux only. ptys is expected to work on macOS, and on Windows
apart from daemon mode (`ptys server start`), but neither is covered by CI yet - `node-pty` prebuilds,
signals, terminal I/O, and shell selection are all platform-sensitive. Coverage for other platforms is
planned.

`node-pty` is a native addon, pinned to a version that ships prebuilt binaries for linux-x64, linux-arm64,
darwin-x64, darwin-arm64, win32-x64 and win32-arm64. Those load without running any install script, so npm
versions that block dependency lifecycle scripts by default install ptys unchanged.

Where no prebuilt binary matches, `node-pty` falls back to compiling itself, which needs both a C++ toolchain
(`python3`, `make`, a C compiler) and permission to run that install script:

```sh
npm i -g @pty-server/ptys@next --allow-scripts=node-pty
```

## Quickstart

```sh
# Start a background server. It binds nothing to the network: local commands
# reach it over a private Unix socket, and need no token.
ptys server start

# Only if a browser or a remote machine has to reach it: bind an address.
# That, and only that, generates the token, printed once (see Security).
ptys server start --instance browser --listen 127.0.0.1:7801

# Create a detached session, or create and attach immediately.
ptys start --name shell bash
ptys run --name editor vim

# Inspect, attach, and stop a session.
ptys list
ptys attach <id>
ptys kill <id>

# Stop the background server.
ptys server stop
```

## Commands

| Command | Notable flags |
| --- | --- |
| `ptys server` / `ptys server run` | Run the server in the foreground. `--instance`, `--listen` (repeatable), `--token`, `--no-auth`, `--allow-origin`, `--browse-root`, `--shell`, `--scrollback`, `--max-closed-sessions`, `--disable-exec` |
| `ptys server start` | Start a background daemon (not supported on Windows). Same server flags as `server run`. |
| `ptys server stop` | Stop a daemon. `--instance`, `--all` |
| `ptys server status` | Show daemon status. `--instance`, `--json` |
| `ptys server restart` | Restart a daemon. `--instance` |
| `ptys start [cmd] [args...]` | Create a detached session. Omitting `cmd` starts the server user's default shell. `--instance`, `--server`, `--name`, `--workspace`, `--cwd`, `--env K=V`, `--size WxH`, `--follow-size`, `--token` |
| `ptys run [cmd] [args...]` | Create a session and attach to it. Omitting `cmd` starts the server user's default shell. `--instance`, `--server`, `--name`, `--workspace`, `--cwd`, `--env K=V`, `--size WxH`, `--follow-size`, `--lossy`, `--token` |
| `ptys list` | List sessions. `--instance`, `--server`, `--token`, `--json` |
| `ptys kill <id>` | Stop a session by ID, ID prefix, or name. `--instance`, `--server`, `--token`, `--signal` |
| `ptys rename <id> <name>` | Change a session name. `--instance`, `--server`, `--token` |
| `ptys event <json>` | Emit an event from an application running in a session. `--request`, `--timeout` |
| `ptys event-listener` | Print global session events as NDJSON. `--instance`, `--server`, `--token` |
| `ptys endpoint <url>` | Report an http(s) URL the session serves, from inside the session. |
| `ptys config origin list` | List origins currently allowed to make browser requests. `--instance`, `--server`, `--token`, `--json` |
| `ptys config origin allow/remove <origin>` | Change the browser Origin allowlist immediately. `--instance`, `--server`, `--token`, `--json` |
| `ptys config listen list` | List the addresses a running server is bound to. Control socket only: `--instance`, `--json` |
| `ptys config listen add/remove <addr>` | Bind or unbind a TCP address on a running server. Control socket only: `--instance`, `--json` |
| `ptys attach <id>` | Attach by ID, ID prefix, or name. `--instance`, `--server`, `--read-only`, `--lossy`, `--token` |
| `ptys read <id>` | Print a session's output as plain text without attaching. `--lines`, `--buffer`, `--after`, `--instance`, `--server`, `--token`, `--json`; see [Reading output](#reading-output) |
| `ptys wait <id>` | Wait until a session prints a text, exits, serves an endpoint or stays quiet. One of `--text`, `--exit`, `--endpoint`, `--quiet`, plus `--after`, `--timeout`, `--instance`, `--server`, `--token`, `--json`; see [Waiting for a session](#waiting-for-a-session) |
| `ptys bridge` | Pipe stdin and stdout to a local server's control socket, byte for byte. A transport for clients such as choux, not an interactive command; see [Bridge](#bridge). Control socket only: `--instance` |

Over the control socket, a session starts in the directory `ptys start` or `ptys run` is run from, and a relative `--cwd` resolves against it. Over `--server`, a session starts at its workspace root, and a relative `--cwd` resolves against that root.

Without `--workspace`, sessions are grouped under the default runner workspace, rooted at the server user's home directory. `--workspace` takes a workspace id, name or id prefix; it only groups the session and never changes its directory. `start` and `run` need a server at protocol 1.1 or newer; after upgrading ptys, restart a daemon that is still running the old version.

### Instances and addresses

A server is identified by its **instance name**, not by an address. `--instance work` names the pidfile, log and control socket under `~/.ptys/run` (`work.pid`, `work.log`, `work.sock`); the default name is `default`. Several instances can run side by side, and a socket-only one binds nothing at all.

`--listen host:port` is separate, and purely about binding. It is repeatable, so one server can answer on several addresses, and passing it at all is what creates the token:

```sh
ptys server start                                                  # control socket only
ptys server start --listen 127.0.0.1:7801                          # + a loopback listener
ptys server start --instance lan --listen 127.0.0.1:7801 --listen 0.0.0.0:8080
```

Client commands mirror the split. `--instance <name>` (or `PTYS_INSTANCE`) reaches a local server over its control socket, with no credential. `--server <addr>` (or `PTYS_SERVER`) reaches an address over TCP, with a token - that is the path for remote servers and for Windows, which has no control socket. Passing both is an error. Every command that takes `--server` also takes `--insecure`; see [Security](#security).

### Bridge

`ptys bridge` is a transport for clients such as choux, not an interactive command. It connects to the control socket of the instance named by `--instance` (or `PTYS_INSTANCE`) and copies stdin to the socket and the socket to stdout as raw bytes, so a client that can only spawn a process - `wsl.exe --exec ...`, `ssh host ...` - can speak HTTP/1.1 and WebSocket to the server over the child's pipes. Only protocol bytes ever reach stdout; diagnostics go to stderr.

It finds the socket exactly as other local commands do, so it reaches a foreground `ptys server run` as well as a daemon, and it never falls back to TCP: `--server`, or `PTYS_SERVER` without `--instance`, is refused. Whoever can run it holds the control socket's authority, with no token.

When the server closes the connection, including the idle close of a keep-alive connection, the bridge flushes stdout and exits. When stdin closes, it half-closes the connection; the server still answers the requests it has already received, and the bridge copies those responses until the server closes. From the moment stdin closes, or the bridge sees the connection end or fail, it has 30 seconds to finish, plus up to one second to write its final stderr line; output the reader has not taken by then is dropped. Before that point there is no deadline: a client that stops reading stdout while stdin is open stalls the bridge, which cannot tell a stopped reader from a slow one, and backpressure can keep it from even seeing the server close. A client must keep reading stdout for as long as stdin is open.

| Exit code | Meaning |
| --- | --- |
| 0 | The connection closed normally |
| 1 | stdin, stdout or the connection failed, the socket could not be opened for another reason (such as `EACCES`), or shutdown did not finish within 30 seconds |
| 2 | Invalid usage: `--server`, `PTYS_SERVER` without `--instance`, unexpected arguments, an invalid instance name, or a platform without a control socket |
| 3 | No usable control socket for the instance: none exists, or only untrusted ones |
| 4 | The control socket refused the connection or is gone: its server is not running |

## Server configuration

`~/.ptys.json` is an optional JSON file containing defaults for `ptys server` and `ptys server start`. Explicit command-line flags override these defaults; repeated `--allow-origin`, `--browse-root` and `--listen` flags replace their corresponding arrays. `server stop` and `server restart` also use the configured `instance` when that flag is omitted, while `server status` lists every daemon unless `--instance` names one.

```json
{
  "instance": "default",
  "listen": ["127.0.0.1:7801"],
  "noAuth": false,
  "allowOrigins": ["https://app.example"],
  "browseRoots": ["/absolute/path/to/workspaces"],
  "shell": "/bin/zsh",
  "scrollback": 5000,
  "maxClosedSessions": 100,
  "disableExec": false
}
```

All fields are optional. `instance` starts with a letter or digit and holds only letters, digits, dots, dashes and underscores (at most 64 characters); `listen` is an array of `host:port` strings, with IPv6 bracketed as `[::1]:7801`, and an omitted or empty one means no TCP listener at all; `noAuth` and `disableExec` are booleans; `allowOrigins` is an array of absolute `http(s)` origins; `browseRoots` is an array of existing directories; `shell` is a non-empty command run by sessions that name none, and defaults to this user's passwd shell rather than the daemon's inherited `SHELL`, which froze when the daemon detached; and `scrollback` and `maxClosedSessions` are non-negative integers. Unknown fields are rejected. Tokens are deliberately not accepted in this file: use `--token`, `PTYS_TOKEN`, or the existing `~/.ptys/token` store.

The same rules apply to the equivalent command-line flags, and they are checked before anything is started, so a rejected value never leaves a listener or a pidfile behind.

`maxClosedSessions` controls how many exited sessions remain available for `ptys list` and late-attach final-screen viewing. The default is 100; set it to `0` to remove sessions as soon as they exit. A session no client has attached to yet is held for 30 seconds regardless, so `ptys run` still collects the output and exit status of a command that finishes before it attaches.

JSON HTTP request bodies are limited to 64 KiB.

`--allow-origin` seeds an in-memory browser Origin allowlist at startup. You can change it without a restart using `ptys config origin allow https://app.example` or `ptys config origin remove https://app.example`; dynamic changes are lost when the server stops.

`--listen` works the same way. A running server can be opened up, or closed again, without a restart:

```sh
ptys config listen add 127.0.0.1:7801     # prints the token if this is the first listener
ptys config listen list
ptys config listen remove 127.0.0.1:7801
```

These commands are accepted **only over the control socket**, so they take `--instance`, never `--server`: opening a network listener is exactly the privilege a network caller must not have, and the reply carries the token. Like runtime origins, runtime listeners are lost when the server stops - `ptys server restart` replays the `--listen` addresses the daemon was started with, and nothing else. `ptys server status` shows what it is bound to now.

`--no-auth` is for trusted local use only. It refuses any non-loopback `--listen` address, accepts API requests only when their `Host` header exactly names one of the bound addresses, and requires `Content-Type: application/json` for JSON API requests. Use normal token authentication for any less-trusted setup, and read [Security](#security) before exposing a server beyond loopback.

### Session introspection and `exec`

Every session on the wire carries `pid`, `cwd` and, while it is running, `process` - the name of whatever is in the foreground right now. `POST /v1/sessions/{id}/exec` complements them by running one buffered command in that session's directory and environment:

```sh
curl -H "authorization: Bearer $PTYS_TOKEN" -H 'content-type: application/json' \
  -d '{"cmd":"tmux","args":["list-windows"],"cwd":"live"}' \
  http://127.0.0.1:7801/v1/sessions/$ID/exec
```

`cwd` selects `"session"` (the directory it was started in, the default) or `"live"` (where the pty is now, so it follows `cd`), and the response says which one it actually used. `cmd` and `args` are passed as discrete arguments - there is no shell, so nothing in them is expanded. A command that cannot be run at all, such as a missing binary, comes back as `200` with `code: null` and the reason in `stderr`, so a client can tell a missing tool from a broken server. Output is capped at 1 MiB per stream, and a command that reaches the cap is stopped rather than drained, so `truncated: true` comes back with `code: null` and the signal that stopped it, not the exit status the command would have had. Commands time out after 5 seconds by default and 60 at most (`timedOut`), and a session may have 4 commands in flight at once, 16 across the server, before further requests get `429`. A stopped command - timed out or truncated - is sent `SIGTERM` and then `SIGKILL` two seconds later, so a request always answers and its slot always comes back, however the command behaves.

This is on by default and **grants any holder of the token the ability to run commands as the server's user**, which the session API already allowed less conveniently. `--disable-exec` (or `"disableExec": true`) removes the route entirely, so it answers `404`. `GET /v1/info` reports `capabilities: ["exec"]` when it is available and `[]` when it is not.

While attached with `ptys attach` or `ptys run`, press `Ctrl-P` then `Ctrl-Q` to detach without stopping the session. To send `Ctrl-P` to the attached program, press `Ctrl-P` twice; a lone `Ctrl-P` is held until the next keypress.

Attach does not reconnect. A deliberate detach exits `0` and a finished session exits with the program's own status, but a dropped connection - including the server dropping a client that cannot keep up - exits nonzero with the reason on stderr, so scripts never mistake lost output for success. Reattach with `ptys attach <id>`; the session is untouched.

## Security

A ptys token is shell access: anyone holding it can spawn processes as the server's user. Token
authentication proves *who* is calling; it does not encrypt anything.

Nothing is bound to the network unless `--listen` asks for it, and a server with no listener never creates a
token at all - there is no credential to leak, and no port for anyone to reach.

Local commands do not use the token in any case. The server accepts requests on a Unix socket in a private
(0700) directory - `~/.ptys/run/<instance>.sock`, or `$XDG_RUNTIME_DIR/ptys` / `/tmp/ptys-<uid>` when the
home path is too long for a socket address. Only the server's own user can connect to it, so no credential
is presented and none is asked for, and the CLI never sends a stored token to a loopback TCP port - on a
shared machine, another user can occupy that port while the server is stopped.
Set `PTYS_TOKEN` or pass `--token` for remote servers, for browser clients, and on Windows, which has no
equivalent socket and therefore requires `--listen`. Over plaintext `http://`, both the
bearer token and the full terminal stream are readable - and the token is replayable - by anyone on the
network path.

ptys does not terminate TLS itself. For any non-loopback setup, run it behind a TLS reverse proxy and point
clients at the `https://` address; attach and event streams follow to `wss://` automatically. Minimal nginx
example (the `Upgrade`/`Connection` headers are required - attach and events are WebSocket):

```nginx
server {
  listen 443 ssl;
  server_name ptys.example;
  ssl_certificate     /etc/ssl/ptys.example.crt;
  ssl_certificate_key /etc/ssl/ptys.example.key;

  location / {
    proxy_pass http://127.0.0.1:7801;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 1d;
  }
}
```

Keep the ptys server itself on a loopback `--listen` address so the proxy is the only way in.

Client commands refuse a plaintext `http://` address whose host is not loopback:

```
$ ptys list --server ptys.example:7801
ptys: refusing plaintext http:// to non-loopback host ptys.example; use https:// (terminate TLS in front of ptys) or pass --insecure / PTYS_INSECURE=1
```

`--insecure`, or `PTYS_INSECURE=1`, lifts that refusal for setups where the network is already trusted (for
example an established VPN or SSH tunnel). It disables a safety check, not a feature - the traffic is still
plaintext.

## Events

Applications running inside a session can emit live events for global listeners:

```sh
ptys event '{"type":"notification","data":{"message":"job done"}}'
ptys event --request --timeout 10 '{"type":"confirmation","data":{"ask":"continue?"}}'
ptys event-listener
```

Every listener receives NDJSON envelopes containing `sessionId`, `type`, and `data`. Built-in events include `session.created` (the public session record), `session.title`, `session.updated`, `session.endpoints` (with `{ endpoints }`), and `session.exited` (with `{ code, signal?, at }`). Request events print only the first reply's `data`; `--timeout 0` waits indefinitely after a listener is connected.

The companion GUI/native client project is called choux.

## Endpoints

Each session record carries `endpoints`: the network ports the session exposes, so a client can link to a dev server without attaching to it. Three sources feed it:

- `output` - an http(s) URL naming this host (`localhost`, a loopback or wildcard address, or one of its own addresses), printed by the session.
- `socket` - on Linux, a TCP port a process of the session listens on, including one that detached from the session's process tree. Every process inherits `PTYS_SESSION_ID`, which is how a detached one is still matched.
- `reported` - a URL the application states itself, which wins over a printed one:

```sh
ptys endpoint https://localhost:8443/admin
```

Ports are checked 1, 2, 4, 8 and 16 seconds after a session starts, about a second after it prints output, and every 30 seconds otherwise. A port disappears after two checks in a row find it closed, and the list is cleared when the session exits. Every change is published as `session.endpoints`.

## Reading output

`ptys read` prints a session's output as plain text, without attaching to it:

```sh
ptys read web --lines 50                     # the newest lines, as displayed now
ptys read web --buffer normal                # the history behind a full-screen program
ptys read web --after "$cursor" > new.txt    # what was printed after a cursor
cursor=$(ptys read web --json | jq -r .cursor)
```

Only the text goes to stdout, with every control character except newlines removed. The cursor to continue from goes to stderr as `ptys: cursor <cursor>`, next to a notice when a full-screen program is active or lines were left out. `--json` prints one object with the text (`lines`, or `text` with `--after`), the `cursor` and the limits that applied. One `--after` read returns about 1 MiB at most; when it fails part of the way, it still prints the text read so far, and the exit code tells why it stopped.

`ptys read` and `ptys wait` need a server at protocol 1.5 or newer. They use two HTTP routes:

- `GET /v1/sessions/<id>/history` - the newest lines of the scrollback and screen, as they are displayed now. `lines` sets how many (200 by default, 10000 at most), within 1 MiB of text. Lines older than that cannot be read, even when `--scrollback` keeps more. While a full-screen program such as vim or tmux is active, only its screen is returned; `buffer=normal` reads the history behind it.
- `GET /v1/sessions/<id>/output?after=<cursor>` - what the session printed after a cursor, up to 256 KiB per response or `maxBytes` when that is less. Without `after` it starts at the oldest output still retained, about the last 1 MiB per session.

Every response carries a `cursor`, and reading from it returns what came next with no gap and no repeat. An `output` response also carries `startCursor`, the position right before its text. A cursor that cannot be honoured is refused with a `code`: `expired_cursor` when the output after it is no longer retained, `foreign_cursor` when it belongs to another session or an earlier server run, `invalid_cursor` when it is malformed. `truncated`, `oldestDropped` and `alternateScreen` state the limits that applied, and `exited` is present once the session has ended. An exited session can be read until it is removed.

`output` is the printed stream, not the display: each step of a progress bar is a line of its own, a jump to another position starts a new line, and full-screen programs appear as fragments of their repaints. It also keeps text that was later cleared from the screen, until newer output pushes it out or the session is removed. Terminal output can hold secrets, so both routes need the same access as `ptys attach`. The event token inside a session never grants it.

### Waiting for a session

`ptys wait` blocks until one condition is met, or until `--timeout` seconds have passed: 30 by default, 60 with `--endpoint`, 86400 at most, and never without a limit.

```sh
ptys start --name web npm run dev && ptys wait web --text ready
cursor=$(ptys wait web --text "build started")
ptys wait web --after "$cursor" --text "build finished" --timeout 600
```

- `--text <text>` - the session printed this literal text, matched against the printed stream described above, so tabs are spaces and a line wrapped by the terminal is one line. **Without `--after` it covers everything still retained**, about the last 1 MiB, so text printed before the wait began counts. With `--after` it covers only what was printed after that cursor. When a session prints faster than the wait can read, dropped output is skipped and the search goes on; if the text is not in the rest either, the result is `history_unavailable`, not a timeout or an exit.
- `--exit` - the session exited, with any status. `--json` reports the status in `exited`.
- `--endpoint` - a process of the session listens on a TCP port (seen on Linux only), or an application reported a URL with `ptys endpoint`. A URL that was only printed does not count, because nothing shows that it is being served; use `--text` for that. This follows the port checks described under [Endpoints](#endpoints): a port can be noticed up to 30 seconds late in a silent session, and one that was closed can still count for about a minute.
- `--quiet <seconds>` - nothing was printed for that long since the wait began. This says nothing about whether the session's work is complete: a build can be silent for minutes, and a finished server can keep logging.

The only thing printed to stdout is the cursor to continue from, and messages go to stderr. After a text match the cursor is right behind the match, so a following `ptys read --after` or `ptys wait --after` misses nothing; in the rare case that this position could not be read, no cursor is printed. After a timeout inside a half-printed match it is before that half. With `--exit`, `--endpoint` and `--quiet`, the cursor is the end of the output, and `--after` only checks that a cursor is still valid for this session.

`--json` prints one object instead, with `outcome`, `message` and, where they apply, `condition`, `sessionId`, `cursor`, `exited`, `endpoints` and `reason`. `ptys read` uses the same exit codes and failure object:

| Exit code | `outcome` | Meaning |
| --- | --- | --- |
| 0 | `met` | The condition was met, or the text was read |
| 1 | `error` | Any other failure: no server, no such session, a lost connection |
| 2 | `usage` | Invalid usage, including a malformed cursor |
| 3 | `timeout` | The timeout passed first |
| 4 | `exited` | The session exited before the condition was met |
| 5 | `access_denied` | The token is missing, wrong, or a session's event token |
| 6 | `history_unavailable` | The output cannot be read. `reason` is `unsupported_server`, `expired_cursor`, `foreign_cursor` or `session_removed` |

A session that is removed during a wait has ended: that meets `--exit`, without a status, and ends `--endpoint` and `--quiet` with 4. `--text` ends with 6, because output printed last can no longer be searched.

## API documentation

The generated [OpenAPI HTTP contract](docs/openapi.yaml) and [AsyncAPI WebSocket contract](docs/asyncapi.yaml) live in `docs/`. Load the OpenAPI file in a Swagger UI; use an AsyncAPI-compatible viewer for the terminal stream.

## Versioning

`@pty-server/ptys` and `@pty-server/protocol` are versioned and released in lockstep: both carry the same
version and are published together from a single `vX.Y.Z` tag, which the release workflow refuses unless it
matches both `package.json` versions exactly. A prerelease version such as `0.1.0-next.0` is published under
the `next` dist tag, never `latest`, so it reaches only installs that ask for it by tag or by exact version. The wire protocol carries its own integer version, reported in
`/v1/info` and in the attach handshake; clients require an exact match and refuse to talk to a server
advertising anything else.

## License

MIT; see [LICENSE](LICENSE).
