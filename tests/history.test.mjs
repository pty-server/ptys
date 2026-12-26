import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "@sinclair/typebox/value";
import { WebSocket } from "ws";
import {
  SESSION_HISTORY_LIMITS,
  SESSION_OUTPUT_LIMITS,
  SessionHistorySchema,
  SessionOutputSchema,
  SessionReadErrorSchema,
} from "@pty-server/protocol";
import { getPort, isolatedHome, startPtysProcess, waitFor, waitForListening } from "./helpers.mjs";

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");
const TOKEN = "history-test-token";
const RAW_ECHO = ["sh", "-c", "stty raw -echo; printf READY; exec cat"];

async function startServer(t, { args = ["--token", TOKEN], home = isolatedHome("ptys-history-home-") } = {}) {
  const port = await getPort();
  const handle = startPtysProcess(t, cliPath, ["server", "--listen", `127.0.0.1:${port}`, ...args], { home });
  await waitForListening(handle);
  return {
    handle,
    home,
    port,
    tcp: { hostname: "127.0.0.1", port, headers: { authorization: `Bearer ${TOKEN}` } },
    anonymous: { hostname: "127.0.0.1", port },
    socket: { socketPath: join(home, ".ptys", "run", "default.sock") },
  };
}

function call(target, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      ...target,
      path,
      method,
      headers: { ...target.headers, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: text === "" ? undefined : JSON.parse(text) }));
    });
    request.on("error", reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function createSession(target, [cmd, ...args], size = {}) {
  const { status, body } = await call(target, "/v1/sessions", { method: "POST", body: { cmd, args, cols: 80, rows: 24, ...size } });
  assert.equal(status, 200);
  return body.id;
}

async function readHistory(target, id, query = {}) {
  const { status, body } = await call(target, `/v1/sessions/${id}/history?${new URLSearchParams(query)}`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(Value.Check(SessionHistorySchema, body));
  return body;
}

async function readOutput(target, id, after) {
  const { status, body } = await call(target, outputPath(id, after));
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(Value.Check(SessionOutputSchema, body));
  return body;
}

function outputPath(id, after) {
  return `/v1/sessions/${id}/output${after === undefined ? "" : `?${new URLSearchParams({ after })}`}`;
}

async function collectOutput(target, id, after, until) {
  let text = "";
  let cursor = after;
  const last = await waitFor(async () => {
    const read = await readOutput(target, id, cursor);
    text += read.text;
    cursor = read.cursor;
    return until(text, read) ? read : undefined;
  }, 15_000, 5);
  return { ...last, text };
}

async function assertRefused(target, path, status, code, options) {
  const response = await call(target, path, options);
  assert.equal(response.status, status, JSON.stringify(response.body).slice(0, 200));
  assert.ok(Value.Check(SessionReadErrorSchema, response.body));
  assert.equal(response.body.code, code);
}

async function attach(t, server, id, query = "") {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v1/sessions/${id}/attach${query}`, { headers: server.tcp.headers });
  t.after(() => ws.terminate());
  const received = { binary: "", control: [] };
  ws.on("message", (data, isBinary) => {
    if (isBinary) received.binary += data.toString();
    else received.control.push(JSON.parse(data.toString()));
  });
  await waitFor(() => received.control.find((message) => message.t === "ready"));
  return { ws, received };
}

async function startEcho(t, server) {
  const id = await createSession(server.tcp, RAW_ECHO);
  await collectOutput(server.tcp, id, undefined, (text) => text.includes("READY"));
  const { ws } = await attach(t, server, id);
  return { id, print: (data) => ws.send(Buffer.from(data)) };
}

test("output printed after a history read is returned once, in order and in full", async (t) => {
  const server = await startServer(t);
  const { id, print } = await startEcho(t, server);

  print("\r\nbuild star");
  await collectOutput(server.tcp, id, undefined, (text) => text.endsWith("build star"));
  const history = await readHistory(server.tcp, id);
  assert.deepEqual(history.lines, ["READY", "build star"]);
  assert.deepEqual([history.truncated, history.oldestDropped, history.alternateScreen, history.exited], [false, false, false, undefined]);

  print("ted\r\n");
  const emoji = Buffer.from("\u{1F600}");
  print(emoji.subarray(0, 2));
  await new Promise((resolve) => setTimeout(resolve, 50));
  print(emoji.subarray(2));
  print("\x1b[3");
  print("2mREA");
  print("DY\x1b[0m");
  const expected = "ted\n\u{1F600}READY";
  const later = await collectOutput(server.tcp, id, history.cursor, (text) => text.length >= expected.length);
  assert.equal(later.text, expected);

  const replayed = await collectOutput(server.tcp, id, history.cursor, (text) => text.length >= expected.length);
  assert.equal(replayed.text, expected);
  assert.equal(replayed.cursor, later.cursor);
  assert.equal((await readOutput(server.tcp, id, later.cursor)).text, "");
});

test("a cursor survives a clear, a resize and the alternate screen", async (t) => {
  const server = await startServer(t);
  const { id, print } = await startEcho(t, server);
  const { cursor } = await readHistory(server.tcp, id);

  print("\r\x1b[H\x1b[2J\x1b[3J10%\r55%");
  await collectOutput(server.tcp, id, cursor, (text) => text.includes("55%"));
  assert.deepEqual((await readHistory(server.tcp, id)).lines, ["55%"]);

  const { ws: resizer } = await attach(t, server, id);
  resizer.send(JSON.stringify({ t: "resize", cols: 20, rows: 5 }));
  await waitFor(async () => ((await call(server.tcp, `/v1/sessions/${id}`)).body.cols === 20 ? true : undefined));

  print("\r\n\x1b[?1049h\x1b[Heditor");
  const inEditor = await collectOutput(server.tcp, id, cursor, (text) => text.includes("editor"));
  assert.equal(inEditor.text, "\n10%\n55%\neditor");
  assert.equal(inEditor.alternateScreen, true);
  const screen = await readHistory(server.tcp, id);
  assert.deepEqual([screen.alternateScreen, screen.lines], [true, ["editor"]]);
  assert.deepEqual((await readHistory(server.tcp, id, { buffer: "normal" })).lines, ["55%"]);

  print("\x1b[?1049lshell");
  assert.equal((await collectOutput(server.tcp, id, inEditor.cursor, (text) => text.includes("shell"))).alternateScreen, false);
});

test("cursors from another session, another server run or a dropped range are told apart", async (t) => {
  const home = isolatedHome("ptys-history-home-");
  const first = await startServer(t, { home });
  const previousId = await createSession(first.tcp, RAW_ECHO);
  const { cursor: previousCursor } = await readHistory(first.tcp, previousId);
  first.handle.proc.kill("SIGTERM");
  await first.handle.exited;

  const server = await startServer(t, { home });
  const { id, print } = await startEcho(t, server);
  const otherId = await createSession(server.tcp, RAW_ECHO);
  const { cursor } = await readHistory(server.tcp, id);

  await assertRefused(server.tcp, outputPath(previousId, previousCursor), 404, "session_not_found");
  await assertRefused(server.tcp, outputPath(id, previousCursor), 409, "foreign_cursor");
  await assertRefused(server.tcp, outputPath(otherId, cursor), 409, "foreign_cursor");
  await assertRefused(server.tcp, outputPath(id, "nonsense"), 400, "invalid_cursor");
  await assertRefused(server.tcp, outputPath(id, ""), 400, "invalid_cursor");
  await assertRefused(server.tcp, outputPath(id, `${id}.999999`), 400, "invalid_cursor");

  const line = `${"x".repeat(1022)}\r\n`;
  for (let sent = 0; sent < SESSION_OUTPUT_LIMITS.retainedBytes * 1.25; sent += line.length) print(line);
  print("END");
  await waitFor(async () => ((await readHistory(server.tcp, id, { lines: 1 })).lines[0] === "END" ? true : undefined), 15_000);
  await assertRefused(server.tcp, outputPath(id, cursor), 410, "expired_cursor");
  const retained = await collectOutput(server.tcp, id, undefined, (_, read) => !read.truncated);
  assert.equal(retained.oldestDropped, true);
  assert.notEqual((await readOutput(server.tcp, id)).startCursor, `${id}.0`);
  assert.ok(retained.text.length <= SESSION_OUTPUT_LIMITS.retainedBytes);
  assert.ok(retained.text.length >= SESSION_OUTPUT_LIMITS.retainedBytes * 0.9);
  assert.ok(retained.text.endsWith("x\nEND"));
});

test("maxBytes ends a read at a chosen byte, never inside a character, and 0 returns only a cursor", async (t) => {
  const server = await startServer(t);
  const id = await createSession(server.tcp, ["printf", "ab\\303\\251cd"]);
  const whole = await collectOutput(server.tcp, id, undefined, (_, read) => read.exited !== undefined);
  assert.equal(whole.text, "ab\u00e9cd");
  const read = async (query) => (await call(server.tcp, `${outputPath(id)}?${new URLSearchParams(query)}`)).body;

  const start = await read({ maxBytes: 0 });
  assert.deepEqual([start.text, start.truncated, start.startCursor], ["", true, start.cursor]);
  for (const [maxBytes, text] of [[2, "ab"], [3, "ab"], [4, "ab\u00e9"], [6, "ab\u00e9cd"]]) {
    const part = await read({ after: start.cursor, maxBytes });
    assert.equal(part.text, text);
    assert.equal(part.startCursor, start.cursor);
    assert.equal(part.truncated, text !== whole.text);
    assert.equal(text + (await read({ after: part.cursor })).text, whole.text);
  }
  assert.deepEqual([(await read({ after: whole.cursor, maxBytes: 0 })).text, (await read({ after: whole.cursor, maxBytes: 0 })).truncated], ["", false]);
  for (const maxBytes of ["-1", "1.5", "ten", "", SESSION_OUTPUT_LIMITS.maxBytes + 1]) {
    await assertRefused(server.tcp, `${outputPath(id)}?${new URLSearchParams({ maxBytes })}`, 400, "invalid_request");
  }
});

test("an exited session stays readable until it is removed", async (t) => {
  const server = await startServer(t);
  const id = await createSession(server.tcp, ["sh", "-c", "printf 'first\\nlast words'; exit 3"]);
  const output = await collectOutput(server.tcp, id, undefined, (_, read) => read.exited !== undefined && !read.truncated);
  assert.equal(output.text, "first\nlast words");
  assert.equal(output.exited.code, 3);
  const history = await readHistory(server.tcp, id);
  assert.deepEqual(history.lines, ["first", "last words"]);
  assert.equal(history.exited.code, 3);

  assert.equal((await call(server.tcp, `/v1/sessions/${id}`, { method: "DELETE" })).status, 204);
  await assertRefused(server.tcp, `/v1/sessions/${id}/history`, 404, "session_not_found");
  await assertRefused(server.tcp, outputPath(id, history.cursor), 404, "session_not_found");
});

test("history responses are limited in lines and bytes and say when they were cut", async (t) => {
  const server = await startServer(t, { args: ["--token", TOKEN, "--scrollback", "20000"] });
  const id = await createSession(server.tcp, ["sh", "-c", "seq 1 12000; exec sleep 60"]);
  await waitFor(async () => ((await readHistory(server.tcp, id, { lines: 1 })).lines[0] === "12000" ? true : undefined), 15_000);

  const byDefault = await readHistory(server.tcp, id);
  assert.equal(byDefault.lines.length, SESSION_HISTORY_LIMITS.defaultLines);
  assert.equal(byDefault.lines.at(-1), "12000");
  assert.equal(byDefault.truncated, true);
  const most = await readHistory(server.tcp, id, { lines: SESSION_HISTORY_LIMITS.maxLines });
  assert.equal(most.lines[0], "2001");
  assert.deepEqual([most.truncated, most.oldestDropped], [true, false]);

  for (const query of ["lines=0", "lines=-1", "lines=1.5", "lines=ten", "lines=", `lines=${SESSION_HISTORY_LIMITS.maxLines + 1}`, "buffer=alternate"]) {
    await assertRefused(server.tcp, `/v1/sessions/${id}/history?${query}`, 400, "invalid_request");
  }

  const wide = await createSession(server.tcp, ["sh", "-c", "head -c 2000000 /dev/zero | tr '\\0' 'w'; exec sleep 60"], { cols: 500 });
  await waitFor(async () => {
    const { lines, truncated } = await readHistory(server.tcp, wide, { lines: 1 });
    return truncated && lines[0].length === SESSION_HISTORY_LIMITS.maxBytes ? true : undefined;
  }, 15_000);
});

test("concurrent readers page through the same output without disturbing each other", async (t) => {
  const server = await startServer(t);
  const id = await createSession(server.tcp, ["sh", "-c", "seq 1 100000; printf DONE"]);
  const expected = `${Array.from({ length: 100_000 }, (_, index) => index + 1).join("\n")}\nDONE`;
  const finished = (_, read) => read.exited !== undefined && !read.truncated;
  const reads = await Promise.all([server.tcp, server.socket, server.tcp, server.socket].map((target) => collectOutput(target, id, undefined, finished)));
  for (const read of reads) assert.ok(read.text === expected, `read ${read.text.length} of ${expected.length} characters`);
});

async function eventToken(server) {
  const id = await createSession(server.socket, ["sh", "-c", "printf '%s\\n' \"$PTYS_EVENT_ENDPOINT\"; exec sleep 60"], { cols: 500 });
  const { text } = await collectOutput(server.socket, id, undefined, (printed) => printed.includes("\n"));
  return { id, token: new URL(text.trim().replace(/^http\+unix:.*:\//, "http://socket/")).searchParams.get("token") };
}

test("only callers that may attach can read, and a session's event token never can", async (t) => {
  const server = await startServer(t);
  const { id, token } = await eventToken(server);
  assert.ok(token.length > 20);
  const query = new URLSearchParams({ token });
  const bearer = { headers: { authorization: `Bearer ${token}` } };

  for (const path of [`/v1/sessions/${id}/history`, `/v1/sessions/${id}/output`]) {
    for (const target of [server.tcp, server.socket]) {
      const allowed = await call(target, path);
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers["cache-control"], "no-store");
      assert.equal(allowed.headers["access-control-allow-origin"], undefined);
      await assertRefused(target, `${path}?${query}`, 403, "access_denied");
    }
    await assertRefused(server.socket, path, 403, "access_denied", bearer);
    for (const attempt of [call(server.anonymous, path), call(server.anonymous, `${path}?${query}`), call(server.anonymous, path, bearer)]) {
      const { status, body } = await attempt;
      assert.deepEqual([status, body], [401, { error: "unauthorized" }]);
    }
  }
});

test("without authentication reads follow the same host rule, and still refuse an event token", async (t) => {
  const server = await startServer(t, { args: ["--no-auth"] });
  const { id, token } = await eventToken(server);
  for (const path of [`/v1/sessions/${id}/history`, `/v1/sessions/${id}/output`]) {
    assert.equal((await call(server.anonymous, path)).status, 200);
    assert.equal((await call(server.anonymous, path, { headers: { host: "attacker.example" } })).status, 403);
    await assertRefused(server.anonymous, `${path}?${new URLSearchParams({ token })}`, 403, "access_denied");
    await assertRefused(server.anonymous, path, 403, "access_denied", { headers: { authorization: `Bearer ${token}` } });
  }
});

test("reads leave attach snapshots viewport-only and keep output and cursors out of the log", async (t) => {
  const server = await startServer(t);
  const id = await createSession(server.tcp, ["sh", "-c", "seq 1 100; printf TOPSECRET; exec sleep 60"], { rows: 5 });
  await collectOutput(server.tcp, id, undefined, (text) => text.includes("TOPSECRET"));
  const history = await readHistory(server.tcp, id);
  assert.equal(history.lines[0], "1");
  await assertRefused(server.tcp, outputPath(id, "TOPSECRET"), 400, "invalid_cursor");
  await assertRefused(server.tcp, `/v1/sessions/${id}/history?lines=TOPSECRET`, 400, "invalid_request");

  const { received } = await attach(t, server, id, "?readonly=1");
  await waitFor(() => (received.binary.includes("TOPSECRET") ? true : undefined));
  assert.match(received.binary, /97\r\n98\r\n99\r\n100\r\nTOPSECRET/);
  assert.doesNotMatch(received.binary, /\b96\b/);
  assert.doesNotMatch(server.handle.stdout + server.handle.stderr, /TOPSECRET/);
  assert.ok(!(server.handle.stdout + server.handle.stderr).includes(history.cursor));
});
