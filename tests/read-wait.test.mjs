import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_MINOR, PROTOCOL_VERSION } from "@pty-server/protocol";
import { WebSocket } from "ws";
import { getPort, isolatedHome, ptysEnvironment, registerTypeScriptResolution, runCli, startPtysProcess, waitFor, waitForListening } from "./helpers.mjs";

registerTypeScriptResolution();

const { TextSearch } = await import("../src/cli/text-search.ts");

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");
const TOKEN = "read-wait-test-token";
const RAW_ECHO = ["sh", "-c", "stty raw -echo; printf 'UP\\r\\n'; exec cat"];
const EXIT = { met: 0, error: 1, usage: 2, timeout: 3, exited: 4, accessDenied: 5, historyUnavailable: 6 };
const CONTROL_CHARACTERS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

async function startServer(t, args = []) {
  const home = isolatedHome("ptys-read-wait-");
  const port = await getPort();
  const handle = startPtysProcess(t, cliPath, ["server", "--listen", `127.0.0.1:${port}`, "--token", TOKEN, ...args], { home });
  await waitForListening(handle);
  const cli = (...cliArgs) => runCli(cliPath, cliArgs, { home });
  return {
    handle,
    home,
    port,
    cli,
    json: async (...cliArgs) => {
      const result = await cli(...cliArgs, "--json");
      return { ...result, body: JSON.parse(result.stdout) };
    },
    start: async (name, ...command) => {
      const started = await cli("start", "--name", name, ...command);
      assert.equal(started.code, 0, started.stderr);
      return started.stdout.trim().split(" ").at(-1);
    },
  };
}

async function attach(t, server, id) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/sessions/${id}/attach`, { headers: { authorization: `Bearer ${TOKEN}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => {
    ws.once("message", resolve);
    ws.once("error", reject);
  });
  return (data) => ws.send(Buffer.from(data));
}

async function startEcho(t, server, name = "echo") {
  const id = await server.start(name, ...RAW_ECHO);
  const { code, body } = await server.json("wait", name, "--text", "UP\n");
  assert.equal(code, EXIT.met);
  return { id, cursor: body.cursor, print: await attach(t, server, id) };
}

function assertFailure({ code, body, stderr }, exitCode, outcome, reason) {
  assert.equal(code, exitCode, stderr);
  assert.deepEqual([body.outcome, body.reason], [outcome, reason]);
  assert.ok(stderr.startsWith("ptys: "), stderr);
  assert.ok(body.message.length > 0);
}

test("TextSearch finds a match across any split and tells where it ends in bytes", () => {
  const text = "a\u00e9 rea ready \u{1F600} go";
  for (const wanted of ["ready", "\u{1F600}", "\u00e9 r", "go", "a"]) {
    const end = Buffer.byteLength(text.slice(0, text.indexOf(wanted) + wanted.length));
    const characters = [...text];
    for (let first = 0; first <= characters.length; first++) {
      for (let second = first; second <= characters.length; second++) {
        const search = new TextSearch(wanted);
        let offset = 0;
        let match;
        for (const page of [characters.slice(0, first), characters.slice(first, second), characters.slice(second)].map((part) => part.join(""))) {
          match = search.findEnd(String(offset), page);
          if (match !== undefined) break;
          offset += Buffer.byteLength(page);
        }
        assert.equal(Number(match.after) + match.bytes, end, `${wanted} split at ${first} and ${second}`);
      }
    }
  }
});

test("TextSearch remembers where an unfinished match started", () => {
  const search = new TextSearch("abab!");
  assert.equal(search.findEnd("0", "\u00e9xab"), undefined);
  assert.deepEqual(search.startOfPartialMatch, { after: "0", bytes: 3 });
  assert.equal(search.findEnd("5", "ab"), undefined);
  assert.deepEqual(search.startOfPartialMatch, { after: "0", bytes: 3 });
  assert.equal(search.findEnd("7", "ab"), undefined);
  assert.deepEqual(search.startOfPartialMatch, { after: "5", bytes: 0 });
  assert.equal(search.findEnd("9", ""), undefined);
  assert.deepEqual(search.startOfPartialMatch, { after: "5", bytes: 0 });
  assert.equal(search.findEnd("9", "-"), undefined);
  assert.equal(search.startOfPartialMatch, undefined);
});

test("TextSearch lets go of an old response when a repeating partial match moves past it", () => {
  const search = new TextSearch("...ok");
  assert.equal(search.findEnd("0", "x....."), undefined);
  assert.deepEqual(search.startOfPartialMatch, { after: "0", bytes: 3 });
  for (const offset of [6, 7, 8, 9]) assert.equal(search.findEnd(String(offset), "."), undefined);
  assert.deepEqual(search.startOfPartialMatch, { after: "7", bytes: 0 });
  assert.deepEqual(search.findEnd("10", "ok"), { after: "10", bytes: 2 });
});

test("read prints plain text to stdout and keeps the cursor out of it", async (t) => {
  const server = await startServer(t);
  const { print } = await startEcho(t, server);
  print("\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07two\r\nend");
  assert.equal((await server.cli("wait", "echo", "--text", "end")).code, EXIT.met);

  const history = await server.cli("read", "echo");
  assert.deepEqual([history.code, history.stdout], [0, "UP\nred\ntwo\nend\n"]);
  const cursor = /^ptys: cursor (\S+)\n$/.exec(history.stderr)[1];
  const limited = await server.cli("read", "echo", "--lines", "2");
  assert.equal(limited.stdout, "two\nend\n");
  assert.match(limited.stderr, /older lines were left out/);

  assert.deepEqual((({ code, stdout }) => ({ code, stdout }))(await server.cli("read", "echo", "--after", cursor)), { code: 0, stdout: "" });
  print("ing\r\nmore");
  assert.equal((await server.cli("wait", "echo", "--after", cursor, "--text", "more")).code, EXIT.met);
  const later = await server.cli("read", "echo", "--after", cursor);
  assert.equal(later.stdout, "ing\nmore");
  const next = /^ptys: cursor (\S+)\n$/.exec(later.stderr)[1];
  assert.notEqual(next, cursor);

  const asJson = await server.json("read", "echo", "--after", cursor);
  assert.deepEqual([asJson.body.text, asJson.body.cursor, asJson.body.truncated, asJson.stderr], ["ing\nmore", next, false, ""]);
  assert.deepEqual((await server.json("read", "echo", "--lines", "1")).body.lines, ["more"]);
});

test("read explains the alternate screen and reaches the history behind it", async (t) => {
  const server = await startServer(t);
  const { print, cursor } = await startEcho(t, server);
  print("shell\r\n\x1b[?1049h\x1b[Heditor");
  assert.equal((await server.cli("wait", "echo", "--text", "editor")).code, EXIT.met);
  const screen = await server.cli("read", "echo");
  assert.equal(screen.stdout, "editor\n");
  assert.match(screen.stderr, /full-screen program is active.*--buffer normal/);
  assert.equal((await server.cli("read", "echo", "--buffer", "normal")).stdout, "UP\nshell\n");
  assert.match((await server.cli("read", "echo", "--after", cursor)).stderr, /repaints appear as fragments/);
});

test("read --after joins every response, and a reader that stops early ends it quietly", async (t) => {
  const server = await startServer(t);
  const id = await server.start("long", "sh", "-c", "seq 1 100000; printf DONE");
  assert.equal((await server.cli("wait", "long", "--exit")).code, EXIT.met);
  const read = await server.cli("read", "long", "--after", `${id}.0`);
  assert.equal(read.stdout, `${Array.from({ length: 100_000 }, (_, index) => index + 1).join("\n")}\nDONE`);
  assert.doesNotMatch(read.stderr, /more output/);

  const proc = spawn("sh", ["-c", '"$@" | head -n 1', "sh", process.execPath, cliPath, "read", "long", "--after", `${id}.0`], { env: ptysEnvironment(server.home), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let errors = "";
  proc.stdout.on("data", (chunk) => { output += chunk; });
  proc.stderr.on("data", (chunk) => { errors += chunk; });
  await new Promise((resolve) => proc.on("close", resolve));
  assert.equal(output, "1\n");
  assert.match(errors, /^ptys: cursor \S+\n$/);
});

test("wait --text covers text already printed, and its cursor continues right behind the match", async (t) => {
  const server = await startServer(t);
  await server.start("web", "sh", "-c", "printf 'step one \\342\\234\\223 step two done'; exec sleep 60");
  const first = await server.cli("wait", "web", "--text", "\u2713");
  assert.equal(first.code, EXIT.met, first.stderr);
  const cursor = first.stdout.trim();
  assert.equal((await server.cli("read", "web", "--after", cursor)).stdout, " step two done");
  const second = await server.json("wait", "web", "--after", cursor, "--text", "step");
  assert.deepEqual([second.code, second.body.outcome, second.body.condition], [EXIT.met, "met", "text"]);
  assert.equal((await server.cli("read", "web", "--after", second.body.cursor)).stdout, " two done");
  assert.equal((await server.cli("wait", "web", "--after", second.body.cursor, "--text", "step", "--timeout", "0.3")).code, EXIT.timeout);
});

test("wait --text sees output printed between two calls and a match split across chunks", async (t) => {
  const server = await startServer(t);
  const { print, cursor } = await startEcho(t, server);
  print("between calls ");
  await waitFor(async () => ((await server.cli("read", "echo", "--after", cursor)).stdout === "between calls " ? true : undefined));
  const between = await server.json("wait", "echo", "--after", cursor, "--text", "between calls");
  assert.equal(between.code, EXIT.met);

  const waiting = server.json("wait", "echo", "--after", between.body.cursor, "--text", "server ready");
  for (const part of ["ser", "ver \x1b[3", "2mre", "a", "dy now"]) {
    print(part);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  const split = await waiting;
  assert.equal(split.code, EXIT.met, split.stderr);
  assert.equal((await server.cli("read", "echo", "--after", split.body.cursor)).stdout, " now");
});

test("a wait that times out inside a match leaves a cursor from which the next wait finds it", async (t) => {
  const server = await startServer(t);
  const { print, cursor } = await startEcho(t, server);
  print("almost rea");
  await waitFor(async () => ((await server.cli("read", "echo", "--after", cursor)).stdout.endsWith("rea") ? true : undefined));
  const first = await server.json("wait", "echo", "--after", cursor, "--text", "ready", "--timeout", "0.5");
  assert.deepEqual([first.code, first.body.outcome], [EXIT.timeout, "timeout"]);
  print("dy");
  const second = await server.json("wait", "echo", "--after", first.body.cursor, "--text", "ready");
  assert.equal(second.code, EXIT.met, second.stderr);
  assert.equal((await server.cli("read", "echo", "--after", first.body.cursor)).stdout, "ready");
});

test("waits tell a match, a premature exit and an exit apart on a session that has already exited", async (t) => {
  const server = await startServer(t);
  await server.start("job", "sh", "-c", "printf 'result: 42'; exit 3");
  const exit = await server.json("wait", "job", "--exit");
  assert.deepEqual([exit.code, exit.body.outcome, exit.body.exited.code], [EXIT.met, "met", 3]);
  assert.match(exit.stderr, /exited with code 3/);

  assert.equal((await server.json("wait", "job", "--text", "result: 42")).code, EXIT.met);
  for (const condition of [["--text", "never"], ["--endpoint"], ["--quiet", "0.1"]]) {
    const early = await server.json("wait", "job", ...condition);
    assert.deepEqual([early.code, early.body.outcome, early.body.exited.code], [EXIT.exited, "exited", 3], condition.join(" "));
    assert.equal(early.body.cursor, exit.body.cursor);
  }
});

test("a session that exits during a wait ends it at once", async (t) => {
  const server = await startServer(t);
  const { id } = await startEcho(t, server);
  const waits = [["--text", "never"], ["--quiet", "20"], ["--endpoint"], ["--exit"]].map((condition) => server.json("wait", "echo", ...condition));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const startedAt = Date.now();
  assert.equal((await server.cli("kill", id)).code, 0);
  assert.deepEqual((await Promise.all(waits)).map(({ code }) => code), [EXIT.exited, EXIT.exited, EXIT.exited, EXIT.met]);
  assert.ok(Date.now() - startedAt < 10_000);
});

test("wait --quiet needs an uninterrupted interval and times out while output continues", async (t) => {
  const server = await startServer(t);
  await server.start("busy", "sh", "-c", "while :; do printf .; sleep 0.05; done");
  const busy = await server.json("wait", "busy", "--quiet", "0.6", "--timeout", "1.5");
  assert.deepEqual([busy.code, busy.body.outcome], [EXIT.timeout, "timeout"]);

  await startEcho(t, server);
  const startedAt = Date.now();
  const quiet = await server.json("wait", "echo", "--quiet", "0.5");
  assert.deepEqual([quiet.code, quiet.body.outcome], [EXIT.met, "met"]);
  assert.ok(Date.now() - startedAt >= 500);
});

test("wait --endpoint is met by a listening port and not by a URL that was only printed", { skip: process.platform !== "linux" }, async (t) => {
  const server = await startServer(t);
  const port = await getPort();
  await server.start("printed", "sh", "-c", `echo http://localhost:${port}/; exec sleep 60`);
  assert.equal((await server.cli("wait", "printed", "--text", "http://")).code, EXIT.met);
  assert.equal((await server.json("wait", "printed", "--endpoint", "--timeout", "0.3")).code, EXIT.timeout);

  await server.start("web", process.execPath, "-e", `require("node:http").createServer().listen(${port}, "127.0.0.1")`);
  const ready = await server.json("wait", "web", "--endpoint");
  assert.equal(ready.code, EXIT.met, ready.stderr);
  assert.deepEqual(ready.body.endpoints.map((endpoint) => endpoint.port), [port]);
  assert.match(ready.stderr, new RegExp(`ready: port ${port}\n`));
});

test("wait --endpoint is met by a URL the application reports", async (t) => {
  const server = await startServer(t);
  await server.start("app", "sh", "-c", `"$0" "$1" endpoint https://localhost:8443/admin; exec sleep 60`, process.execPath, cliPath);
  const ready = await server.json("wait", "app", "--endpoint");
  assert.equal(ready.code, EXIT.met, ready.stderr);
  assert.equal(ready.body.endpoints[0].url, "https://localhost:8443/admin");
});

test("expired, foreign and malformed cursors are told apart by every condition", async (t) => {
  const server = await startServer(t);
  await server.start("flood", "sh", "-c", "head -c 1500000 /dev/zero | tr '\\0' x; printf END; exec sleep 60");
  assert.equal((await server.cli("wait", "flood", "--text", "END")).code, EXIT.met);
  const { cursor: foreign } = await startEcho(t, server);
  const id = JSON.parse((await server.cli("list", "--json")).stdout).find((session) => session.name === "flood").id;

  const commands = [["read"], ["wait", "--text", "END"], ["wait", "--exit"], ["wait", "--endpoint"], ["wait", "--quiet", "0.1"]];
  for (const [command, ...condition] of commands) {
    const withCursor = (cursor) => server.json(command, "flood", ...condition, "--after", cursor);
    assertFailure(await withCursor(`${id}.0`), EXIT.historyUnavailable, "history_unavailable", "expired_cursor");
    assertFailure(await withCursor(foreign), EXIT.historyUnavailable, "history_unavailable", "foreign_cursor");
    assertFailure(await withCursor("nonsense"), EXIT.usage, "usage");
  }
});

test("a wait without a cursor searches retained output larger than one response", async (t) => {
  const server = await startServer(t);
  await server.start("big", "sh", "-c", "head -c 700000 /dev/zero | tr '\\0' x; printf MARK; head -c 100000 /dev/zero | tr '\\0' y; exec sleep 60");
  const found = await server.json("wait", "big", "--text", "xMARKy");
  assert.equal(found.code, EXIT.met);
  assert.ok(found.body.cursor.endsWith(".700005"), found.body.cursor);
});

test("invalid usage exits with its own code before any request", async (t) => {
  const home = isolatedHome();
  const invalid = [
    ["wait", "web"],
    ["wait", "web", "--exit", "--endpoint"],
    ["wait", "web", "--text", ""],
    ["wait", "web", "--text", "a\tb"],
    ["wait", "web", "--text", "x".repeat(4097)],
    ["wait", "web", "--exit", "--timeout", "0"],
    ["wait", "web", "--exit", "--timeout", "soon"],
    ["wait", "web", "--exit", "--timeout", "1e3"],
    ["wait", "web", "--exit", "--timeout", "86401"],
    ["wait", "web", "--quiet", "0"],
    ["wait", "web", "--quiet", "30"],
    ["wait", "web", "extra", "--exit"],
    ["wait", "--exit"],
    ["wait", "web", "--unknown"],
    ["read", "web", "--lines", "0"],
    ["read", "web", "--lines", "10001"],
    ["read", "web", "--buffer", "other"],
    ["read", "web", "--after", "cursor", "--lines", "5"],
    ["read", "web", "--instance", "one", "--server", "localhost:1"],
    ["read", "web", "--server", "ptys.example:7801"],
  ];
  await Promise.all(invalid.map(async (args) => {
    const plain = await runCli(cliPath, args, { home });
    assert.deepEqual([plain.code, plain.stdout], [EXIT.usage, ""], args.join(" "));
    assert.notEqual(plain.stderr, "");
    const json = await runCli(cliPath, [...args, "--json"], { home });
    assert.equal(json.code, EXIT.usage);
    assert.equal(JSON.parse(json.stdout).outcome, "usage");
  }));
  const noServer = await runCli(cliPath, ["read", "web", "--json"], { home });
  assert.deepEqual([noServer.code, JSON.parse(noServer.stdout).outcome], [EXIT.error, "error"]);
});

function eventToken(server, id) {
  return new Promise((resolve, reject) => {
    httpRequest({ hostname: "127.0.0.1", port: server.port, path: `/v1/sessions/${id}/output`, headers: { authorization: `Bearer ${TOKEN}` } }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve(/token=([\w%-]+)/.exec(JSON.parse(body).text)[1]));
    }).on("error", reject).end();
  });
}

test("a wrong token and a session's event token are denied", async (t) => {
  const server = await startServer(t);
  const id = await server.start("env", "sh", "-c", "printf '%s\\n' \"$PTYS_EVENT_ENDPOINT\"; exec sleep 60");
  assert.equal((await server.cli("wait", "env", "--text", "token=")).code, EXIT.met);
  await server.cli("wait", "env", "--quiet", "0.2");
  for (const token of ["wrong", await eventToken(server, id)]) {
    for (const command of [["read", "env"], ["wait", "env", "--exit"]]) {
      const denied = await server.json(...command, "--server", `127.0.0.1:${server.port}`, "--token", token);
      assertFailure(denied, EXIT.accessDenied, "access_denied");
    }
  }
  assert.equal((await server.cli("read", "env", "--server", `127.0.0.1:${server.port}`, "--token", TOKEN)).code, 0);
});

test("reads and waits keep session output out of the server log and their own messages", async (t) => {
  const server = await startServer(t);
  await server.start("secret", "sh", "-c", "printf TOPSECRET; exec sleep 60");
  const results = [
    await server.cli("wait", "secret", "--text", "TOPSECRET"),
    await server.cli("wait", "secret", "--text", "other", "--timeout", "0.2"),
    await server.cli("read", "secret"),
  ];
  assert.equal(results[2].stdout, "TOPSECRET\n");
  for (const text of [server.handle.stdout, server.handle.stderr, results[0].stdout, ...results.map((result) => result.stderr)]) {
    assert.doesNotMatch(text, /TOPSECRET/);
  }
});

const STUB_ID = "5e55a0e1-0000-4000-8000-000000000000";

async function startStub(t, handlers, info = { protocol: PROTOCOL_VERSION, protocolMinor: PROTOCOL_MINOR }) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://stub");
    requests.push(url.pathname);
    const reply = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/v1/info") reply(200, info);
    else if (url.pathname === "/v1/sessions") reply(200, [{ id: STUB_ID, name: "stub" }]);
    else handlers[url.pathname.split("/")[4] ?? "session"](reply, url.searchParams, requests.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const home = isolatedHome();
  return {
    requests,
    cli: (command, ...args) => runCli(cliPath, [command, "stub", "--server", `127.0.0.1:${server.address().port}`, ...args], { home }),
    json: async (command, ...args) => {
      const result = await runCli(cliPath, [command, "stub", "--server", `127.0.0.1:${server.address().port}`, ...args, "--json"], { home });
      return { ...result, body: JSON.parse(result.stdout) };
    },
  };
}

test("a server without the history API is reported before it is asked for a session", async (t) => {
  const stub = await startStub(t, {}, { protocol: PROTOCOL_VERSION, protocolMinor: 4 });
  assertFailure(await stub.json("read"), EXIT.historyUnavailable, "history_unavailable", "unsupported_server");
  for (const condition of [["--text", "x"], ["--exit"], ["--endpoint"], ["--quiet", "1"]]) {
    assertFailure(await stub.json("wait", ...condition), EXIT.historyUnavailable, "history_unavailable", "unsupported_server");
  }
  assert.deepEqual([...new Set(stub.requests)], ["/v1/info"]);
});

test("a session removed during a wait has ended, but its unread text is unavailable", async (t) => {
  const removed = (reply) => reply(404, { error: "session not found", code: "session_not_found" });
  const stub = await startStub(t, { output: removed, history: removed, session: removed });
  assertFailure(await stub.json("read"), EXIT.historyUnavailable, "history_unavailable", "session_removed");
  assertFailure(await stub.json("wait", "--text", "x"), EXIT.historyUnavailable, "history_unavailable", "session_removed");
  const outcomes = await Promise.all([["--exit"], ["--endpoint"], ["--quiet", "1"]].map((condition) => stub.json("wait", ...condition)));
  assert.deepEqual(outcomes.map(({ code, body }) => [code, body.outcome, body.exited]), [
    [EXIT.met, "met", undefined],
    [EXIT.exited, "exited", undefined],
    [EXIT.exited, "exited", undefined],
  ]);
});

test("a server that stops answering cannot hold a wait past its timeout", async (t) => {
  const stub = await startStub(t, { output: () => {}, history: () => {}, session: () => {} });
  const startedAt = Date.now();
  await Promise.all([["--text", "x"], ["--exit"], ["--endpoint"], ["--quiet", "0.1"]].map(async (condition) => {
    const hung = await stub.json("wait", ...condition, "--after", "earlier", "--timeout", "0.2");
    assert.deepEqual([hung.code, hung.body.outcome, hung.body.cursor], [EXIT.timeout, "timeout", "earlier"], hung.stderr);
  }));
  assert.ok(Date.now() - startedAt < 10_000);
});

test("a refused read during a wait is an access denial, and a broken connection is an error", async (t) => {
  const page = { sessionId: STUB_ID, startCursor: `${STUB_ID}.0`, cursor: `${STUB_ID}.0`, text: "", alternateScreen: false, truncated: false, oldestDropped: false };
  let reads = 0;
  const stub = await startStub(t, {
    output: (reply) => (++reads < 4 ? reply(200, page) : reply(403, { error: "a session event token does not grant reading output", code: "access_denied" })),
  });
  assertFailure(await stub.json("wait", "--text", "x"), EXIT.accessDenied, "access_denied");
  assert.equal(reads, 4);

  const broken = await startStub(t, { history: (reply) => reply(500, { error: "internal server error" }) });
  assertFailure(await broken.json("wait", "--exit"), EXIT.error, "error");
});

const PAGE = { sessionId: STUB_ID, alternateScreen: false, truncated: false, oldestDropped: true };
const EXPIRED = [410, { error: "output after the cursor is no longer retained", code: "expired_cursor" }];

test("a wait whose match position can no longer be read reports the match without a cursor", async (t) => {
  const stub = await startStub(t, {
    output: (reply, query) => (query.has("maxBytes") ? reply(...EXPIRED) : reply(200, { ...PAGE, startCursor: "start", cursor: "end", text: "server ready now" })),
  });
  const found = await stub.json("wait", "--text", "ready");
  assert.deepEqual([found.code, found.body.outcome, found.body.cursor], [EXIT.met, "met", undefined], found.stderr);
  assert.match(found.stderr, /cursor behind it could not be read/);
});

test("a wait outrun by the session searches the rest, and never calls a missing text a timeout", async (t) => {
  const pages = {
    given: { cursor: "outrun", text: "rea" },
    rest: { cursor: "end", text: "dy build done" },
    end: { cursor: "end", text: "" },
  };
  let outrun = false;
  const stub = await startStub(t, {
    output: (reply, query) => {
      const startCursor = query.get("after") ?? (outrun ? "rest" : "given");
      if (query.has("maxBytes")) reply(200, { ...PAGE, startCursor, cursor: `${startCursor}+${query.get("maxBytes")}`, text: "" });
      else if (startCursor === "outrun") {
        outrun = true;
        reply(...EXPIRED);
      } else reply(200, { ...PAGE, startCursor, ...pages[startCursor] });
    },
  });
  for (const after of [[], ["--after", "given"], ["--after", "outrun"]]) {
    outrun = false;
    const found = await stub.json("wait", "--text", "build done", ...after);
    assert.deepEqual([found.code, found.body.cursor], [EXIT.met, "rest+13"], found.stderr);
    outrun = false;
    const missing = await stub.json("wait", "--text", "ready", ...after, "--timeout", "0.5");
    assertFailure(missing, EXIT.historyUnavailable, "history_unavailable", "expired_cursor");
    assert.equal(missing.body.cursor, "end");
  }
});

test("a wait outrun at its deadline still searches what is retained, and never returns an expired cursor", async (t) => {
  const outrunLate = (rest) => ({
    output: (reply, query) => {
      if (query.get("maxBytes") === "0") reply(200, { ...PAGE, startCursor: "given", cursor: "given", text: "" });
      else if (query.has("maxBytes")) reply(200, { ...PAGE, startCursor: "rest", cursor: "behind", text: "" });
      else if (query.get("after") === "given") setTimeout(() => reply(...EXPIRED), 700);
      else rest(reply);
    },
  });
  const wait = ["wait", "--text", "ready", "--after", "given", "--timeout", "0.5"];
  const answering = await startStub(t, outrunLate((reply) => reply(200, { ...PAGE, startCursor: "rest", cursor: "end", text: "ready now" })));
  const found = await answering.json(...wait);
  assert.deepEqual([found.code, found.body.cursor], [EXIT.met, "behind"], found.stderr);

  const hanging = await startStub(t, outrunLate(() => {}));
  const hung = await hanging.json(...wait);
  assertFailure(hung, EXIT.historyUnavailable, "history_unavailable", "expired_cursor");
  assert.equal(hung.body.cursor, undefined);
});

test("a 404 that does not come from ptys never counts as the end of a session", async (t) => {
  const proxy = (reply) => reply(404, { message: "no route" });
  const stub = await startStub(t, { output: proxy, history: proxy, session: proxy });
  assertFailure(await stub.json("read"), EXIT.error, "error");
  for (const condition of [["--text", "x"], ["--exit"], ["--endpoint"], ["--quiet", "1"]]) {
    assertFailure(await stub.json("wait", ...condition), EXIT.error, "error");
  }
});

test("read --after keeps the text read before a failure and exits with its cause", async (t) => {
  const stub = await startStub(t, {
    output: (reply, query) => (query.get("after") === "start"
      ? reply(200, { ...PAGE, cursor: "middle", text: "first part", truncated: true })
      : reply(404, { error: "session not found", code: "session_not_found" })),
  });
  const plain = await stub.cli("read", "--after", "start");
  assert.deepEqual([plain.code, plain.stdout], [EXIT.historyUnavailable, "first part"]);
  assert.match(plain.stderr, /^ptys: cursor middle\nptys: the session was removed/);
  const asJson = await stub.json("read", "--after", "start");
  assertFailure(asJson, EXIT.historyUnavailable, "history_unavailable", "session_removed");
  assert.deepEqual([asJson.body.text, asJson.body.cursor], ["first part", "middle"]);
});

test("no control character from a server reaches the terminal", async (t) => {
  const hostile = "\x1b]0;owned\x07\x9b31m\x7fbad\r";
  const session = { sessionId: STUB_ID, startCursor: "start", cursor: `c${hostile}`, alternateScreen: false, truncated: false, oldestDropped: false };
  const stub = await startStub(t, {
    output: (reply, query) => (query.get("after") === "refused" ? reply(500, { error: hostile }) : reply(200, { ...session, text: `line\n${hostile}` })),
    history: (reply) => reply(200, { ...session, lines: [hostile, "ok"] }),
    session: (reply) => reply(200, { id: STUB_ID, endpoints: [{ port: 1, bind: [], source: "reported", firstSeen: 0, url: hostile }] }),
  });
  for (const args of [["read"], ["read", "--after", "x"], ["read", "--after", "refused"], ["wait", "--text", "line"], ["wait", "--endpoint"]]) {
    for (const extra of [[], ["--json"]]) {
      const { stdout, stderr } = await stub.cli(...args, ...extra);
      assert.doesNotMatch(stdout + stderr, CONTROL_CHARACTERS, [...args, ...extra].join(" "));
      assert.match(stdout + stderr, /bad/);
    }
  }
  assert.equal((await stub.json("read")).body.lines[0], hostile);
});
