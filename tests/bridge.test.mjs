import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { isolatedHome, registerTypeScriptResolution, spawnPtys, waitFor } from "./helpers.mjs";

registerTypeScriptResolution();
const { exitAfterFlush, runBridge } = await import("../src/cli/bridge.ts");

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");
const HOST = "default.ptys.local";

let home;
let socketDir;
let server;

before(async () => {
  home = isolatedHome("ptys-bridge-home-");
  socketDir = privateDirectory("ptys-bridge-sockets-");
  server = spawnPtys(cliPath, ["server"], { home, env: { PTYS_SOCKET_DIR: socketDir } });
  let stdout = "";
  server.stdout.on("data", (chunk) => { stdout += chunk; });
  await waitFor(() => (stdout.includes("listening on unix:") ? true : undefined));
});

after(() => server?.kill());

function startBridge(t, { args = [], env = {}, bridgeHome = home } = {}) {
  const proc = spawnPtys(cliPath, ["bridge", ...args], {
    home: bridgeHome,
    env: { PTYS_SOCKET_DIR: socketDir, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => proc.kill("SIGKILL"));
  const chunks = [];
  const output = new PassThrough();
  let stderr = "";
  proc.stdout.on("data", (chunk) => {
    chunks.push(chunk);
    output.write(chunk);
  });
  proc.stdout.on("end", () => output.end());
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  proc.stdin.on("error", () => {});
  return {
    proc,
    exited: new Promise((resolve) => proc.on("close", (code) => resolve(code))),
    connection: () => Duplex.from({ readable: output, writable: proc.stdin }),
    get stdout() { return Buffer.concat(chunks); },
    get stderr() { return stderr; },
  };
}

function httpRequest(method, path, body) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const headers = body === undefined
    ? ""
    : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`;
  return Buffer.from(`${method} ${path} HTTP/1.1\r\nHost: ${HOST}\r\n${headers}\r\n${payload}`);
}

function headerValue(fields, name) {
  const prefix = `${name}:`;
  const field = fields.find((candidate) => candidate.toLowerCase().startsWith(prefix));
  return field?.slice(prefix.length).trim();
}

function readBody(bytes, start, fields) {
  const length = headerValue(fields, "content-length");
  if (length !== undefined) {
    const end = start + Number(length);
    return bytes.length < end ? undefined : { body: bytes.subarray(start, end), end };
  }
  assert.equal(headerValue(fields, "transfer-encoding"), "chunked", "response with neither Content-Length nor chunked encoding");
  const parts = [];
  let offset = start;
  for (;;) {
    const lineEnd = bytes.indexOf("\r\n", offset);
    if (lineEnd < 0) return undefined;
    const size = bytes.subarray(offset, lineEnd).toString("latin1");
    assert.match(size, /^[0-9a-f]+$/i, "malformed chunk size");
    const dataStart = lineEnd + 2;
    const dataEnd = dataStart + parseInt(size, 16);
    if (bytes.length < dataEnd + 2) return undefined;
    assert.equal(bytes.subarray(dataEnd, dataEnd + 2).toString("latin1"), "\r\n", "chunk not terminated by CRLF");
    if (dataEnd === dataStart) return { body: Buffer.concat(parts), end: dataEnd + 2 };
    parts.push(bytes.subarray(dataStart, dataEnd));
    offset = dataEnd + 2;
  }
}

function parseResponses(bytes) {
  const responses = [];
  let offset = 0;
  for (;;) {
    const headerEnd = bytes.indexOf("\r\n\r\n", offset);
    if (headerEnd < 0) break;
    const [statusLine, ...fields] = bytes.subarray(offset, headerEnd).toString("latin1").split("\r\n");
    const status = /^HTTP\/1\.1 (\d{3}) /.exec(statusLine);
    assert.ok(status, `stdout holds something other than an HTTP response: ${JSON.stringify(statusLine)}`);
    const body = readBody(bytes, headerEnd + 4, fields);
    if (body === undefined) break;
    responses.push({ status: Number(status[1]), body: body.body.toString("utf8") });
    offset = body.end;
  }
  return { responses, consumed: offset };
}

function awaitResponses(bridge, count, timeoutMs = 5000) {
  return waitFor(() => {
    const parsed = parseResponses(bridge.stdout);
    return parsed.responses.length >= count ? parsed : undefined;
  }, timeoutMs);
}

function assertOnlyResponses(bridge, count) {
  const { responses, consumed } = parseResponses(bridge.stdout);
  assert.equal(responses.length, count);
  assert.equal(consumed, bridge.stdout.length, "stdout holds bytes beyond the HTTP responses");
  return responses;
}

async function createSession(t, body) {
  const bridge = startBridge(t);
  bridge.proc.stdin.end(httpRequest("POST", "/v1/sessions", { args: [], env: {}, cols: 80, rows: 24, ...body }));
  assert.equal(await bridge.exited, 0, bridge.stderr);
  const [response] = assertOnlyResponses(bridge, 1);
  assert.equal(response.status, 200, response.body);
  return JSON.parse(response.body);
}

async function openWebSocket(t, path) {
  const bridge = startBridge(t);
  const ws = new WebSocket(`ws://${HOST}${path}`, { createConnection: () => bridge.connection() });
  const text = [];
  const binary = [];
  ws.on("message", (data, isBinary) => (isBinary ? binary.push(data) : text.push(JSON.parse(data.toString()))));
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return { ws, bridge, text, output: () => Buffer.concat(binary) };
}

async function closeWebSocket({ ws, bridge }) {
  ws.close();
  assert.equal(await bridge.exited, 0, bridge.stderr);
  assert.equal(bridge.stdout.subarray(0, 13).toString("latin1"), "HTTP/1.1 101 ");
}

async function refusedBridge(t, options) {
  const bridge = startBridge(t, { bridgeHome: isolatedHome(), ...options });
  const code = await bridge.exited;
  assert.equal(bridge.stdout.length, 0, "a refused bridge wrote to stdout");
  assert.match(bridge.stderr, /^ptys bridge: [^\n]+\n$/);
  return { code, stderr: bridge.stderr };
}

function privateDirectory(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("two keep-alive requests share one bridge process, which exits 0 once stdin closes", async (t) => {
  assert.equal(existsSync(join(home, ".ptys", "run", "default.pid")), false, "the server under test runs in the foreground with no pidfile");
  const bridge = startBridge(t);

  bridge.proc.stdin.write(httpRequest("GET", "/v1/info"));
  await awaitResponses(bridge, 1);
  bridge.proc.stdin.write(httpRequest("GET", "/v1/info"));
  await awaitResponses(bridge, 2);
  bridge.proc.stdin.end();

  assert.equal(await bridge.exited, 0, bridge.stderr);
  for (const response of assertOnlyResponses(bridge, 2)) {
    assert.equal(response.status, 200, response.body);
    JSON.parse(response.body);
  }
  assert.equal(bridge.stderr, "");
});

test("closing stdin right after a request still delivers the whole response, then EOF and exit 0", async (t) => {
  const session = await createSession(t, { cmd: "cat" });
  const bridge = startBridge(t);

  bridge.proc.stdin.end(httpRequest("POST", `/v1/sessions/${session.id}/exec`, { cmd: "sh", args: ["-c", "sleep 0.5; printf answered"] }));

  assert.equal(await bridge.exited, 0, bridge.stderr);
  const [response] = assertOnlyResponses(bridge, 1);
  assert.equal(response.status, 200, response.body);
  assert.equal(JSON.parse(response.body).stdout, "answered");
});

test("the server's keep-alive idle close ends the bridge while stdin stays open", async (t) => {
  const bridge = startBridge(t);

  bridge.proc.stdin.write(httpRequest("GET", "/v1/info"));
  await awaitResponses(bridge, 1);
  const answeredAt = Date.now();
  const code = await Promise.race([bridge.exited, delay(7_500, "still running", { ref: false })]);

  assert.equal(code, 0, `${code} ${Date.now() - answeredAt} ms after the response: ${bridge.stderr}`);
  assert.equal(bridge.proc.stdin.writableEnded, false);
  assertOnlyResponses(bridge, 1);
});

test("an events WebSocket through a bridge sees a session created over another bridge", async (t) => {
  const events = await openWebSocket(t, "/v1/events");

  const session = await createSession(t, { cmd: "cat" });

  await waitFor(() => events.text.find((message) =>
    message.t === "event" && message.event.type === "session.created" && message.event.sessionId === session.id));
  await closeWebSocket(events);
});

test("attach binary frames cross a bridge in both directions", async (t) => {
  const session = await createSession(t, { cmd: "cat" });
  const attach = await openWebSocket(t, `/v1/sessions/${session.id}/attach?cols=80&rows=24`);
  const ready = await waitFor(() => attach.text.find((message) => message.t === "ready"));
  assert.equal(ready.sessionId, session.id);

  attach.ws.send(Buffer.from("through-the-bridge\r"));

  await waitFor(() => (attach.output().toString().split("through-the-bridge").length > 2 ? true : undefined));
  await closeWebSocket(attach);
});

test("1 MiB of attach input crosses a bridge intact", async (t) => {
  const payload = Buffer.from(randomBytes(786_432).toString("base64"));
  assert.equal(payload.length, 1024 * 1024);
  const digest = createHash("sha256").update(payload).digest("hex");
  const session = await createSession(t, {
    cmd: "sh",
    args: ["-c", `stty raw -echo; printf READY; head -c ${payload.length} | sha256sum`],
  });
  const attach = await openWebSocket(t, `/v1/sessions/${session.id}/attach?cols=80&rows=24`);
  await waitFor(() => (attach.output().includes("READY") ? true : undefined));

  for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
    attach.ws.send(payload.subarray(offset, offset + 64 * 1024));
  }

  await waitFor(() => (attach.output().includes(digest) ? true : undefined), 20_000);
  await closeWebSocket(attach);
});

test("a response of more than 1 MiB crosses a bridge intact", async (t) => {
  const session = await createSession(t, { cmd: "cat" });
  const expected = Array.from({ length: 150_000 }, (_, index) => `${index + 1}\n`).join("");
  const bridge = startBridge(t);

  bridge.proc.stdin.write(httpRequest("POST", `/v1/sessions/${session.id}/exec`, { cmd: "seq", args: ["1", "150000"] }));
  await awaitResponses(bridge, 1, 10_000);
  bridge.proc.stdin.end();

  assert.equal(await bridge.exited, 0, bridge.stderr);
  const [response] = assertOnlyResponses(bridge, 1);
  assert.ok(bridge.stdout.length > 1024 * 1024, `only ${bridge.stdout.length} bytes`);
  assert.equal(response.status, 200, response.body.slice(0, 200));
  const result = JSON.parse(response.body);
  assert.equal(result.truncated, false);
  assert.equal(result.stdout, expected);
});

test("--instance reaches the control socket even when PTYS_SERVER is set", async (t) => {
  const bridge = startBridge(t, { args: ["--instance", "default"], env: { PTYS_SERVER: "127.0.0.1:9" } });

  bridge.proc.stdin.end(httpRequest("GET", "/v1/info"));

  assert.equal(await bridge.exited, 0, bridge.stderr);
  assert.equal(assertOnlyResponses(bridge, 1)[0].status, 200);
});

test("no server for the instance exits 3 and names the instance from PTYS_INSTANCE", async (t) => {
  const { code, stderr } = await refusedBridge(t, {
    env: { PTYS_INSTANCE: "bridge-missing", PTYS_SOCKET_DIR: privateDirectory("ptys-bridge-empty-") },
  });

  assert.equal(code, 3);
  assert.match(stderr, /no ptys server for instance bridge-missing/);
  assert.doesNotMatch(stderr, /ignored/);
});

test("a socket in a directory other users can write is refused with exit 3 and never connected to", async (t) => {
  const directory = privateDirectory("ptys-bridge-shared-");
  chmodSync(directory, 0o777);
  const socketPath = join(directory, "default.sock");
  let connections = 0;
  const impostor = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => impostor.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => impostor.close(resolve)));

  const { code, stderr } = await refusedBridge(t, { env: { PTYS_SOCKET_DIR: directory } });

  assert.equal(code, 3);
  assert.ok(stderr.includes(`ignored ${socketPath}: not a socket owned by you inside a private directory`), stderr);
  assert.equal(connections, 0, "the bridge connected to a socket in a world-writable directory");
});

test("a stale socket left by a dead server exits 4", async (t) => {
  const directory = privateDirectory("ptys-bridge-stale-");
  const socketPath = join(directory, "default.sock");
  const holder = spawn(
    process.execPath,
    ["-e", "require('node:net').createServer().listen(process.argv[1], () => console.log('listening'))", socketPath],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  t.after(() => holder.kill("SIGKILL"));
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.once("close", resolve));
  assert.equal(existsSync(socketPath), true, "a killed listener leaves its socket behind");

  const { code, stderr } = await refusedBridge(t, { env: { PTYS_SOCKET_DIR: directory } });

  assert.equal(code, 4);
  assert.match(stderr, /ECONNREFUSED .*no ptys server is running for instance default/);
});

test("--server is refused as invalid usage", async (t) => {
  const { code, stderr } = await refusedBridge(t, {
    args: ["--server", "127.0.0.1:9"],
    env: { PTYS_SOCKET_DIR: privateDirectory("ptys-bridge-empty-") },
  });

  assert.equal(code, 2);
  assert.match(stderr, /--server is not accepted/);
});

test("PTYS_SERVER without --instance is refused as invalid usage", async (t) => {
  const { code, stderr } = await refusedBridge(t, {
    env: { PTYS_SERVER: "127.0.0.1:9", PTYS_SOCKET_DIR: privateDirectory("ptys-bridge-empty-") },
  });

  assert.equal(code, 2);
  assert.match(stderr, /PTYS_SERVER is set/);
});

test("a closed stdout ends the bridge promptly with a single stderr line", async (t) => {
  const bridge = startBridge(t);
  bridge.proc.stdout.destroy();

  bridge.proc.stdin.write(httpRequest("GET", "/v1/info"));
  const code = await Promise.race([bridge.exited, delay(3_000, "still running", { ref: false })]);

  assert.equal(code, 1, bridge.stderr);
  assert.match(bridge.stderr, /^ptys bridge: stdout failed: [^\n]*EPIPE[^\n]*\n$/);
});

test("unexpected positional arguments are invalid usage, not a silent default instance", async (t) => {
  const bridge = startBridge(t, {
    args: ["production"],
    bridgeHome: isolatedHome(),
    env: { PTYS_SOCKET_DIR: privateDirectory("ptys-bridge-empty-") },
  });

  assert.equal(await bridge.exited, 2, bridge.stderr);
  assert.equal(bridge.stdout.length, 0);
  assert.match(bridge.stderr, /too many arguments/);
});

test("a socket that denies connecting exits 1 with the cause, not as a stopped server", { skip: process.getuid?.() === 0 && "root bypasses socket permissions" }, async (t) => {
  const directory = privateDirectory("ptys-bridge-denied-");
  const socketPath = join(directory, "default.sock");
  const listener = createServer((socket) => socket.destroy());
  await new Promise((resolve) => listener.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  chmodSync(socketPath, 0o000);

  const { code, stderr } = await refusedBridge(t, { env: { PTYS_SOCKET_DIR: directory } });

  assert.equal(code, 1);
  assert.match(stderr, /EACCES/);
  assert.doesNotMatch(stderr, /not running/);
});

async function fakeControlSocket(t, onConnection, { allowHalfOpen = false } = {}) {
  const socketPath = join(privateDirectory("ptys-bridge-fake-"), "default.sock");
  const sockets = new Set();
  const listener = createServer({ allowHalfOpen }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise((resolve) => listener.listen(socketPath, resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => listener.close(resolve));
  });
  return socketPath;
}

function stalledWritable() {
  const pending = [];
  const stdout = new Writable({
    write(chunk, encoding, callback) {
      pending.push(callback);
    },
  });
  return { stdout, fail: (error) => pending.splice(0).forEach((callback) => callback(error)) };
}

test("stdout failing while output is flushed after the server closed is reported as a stdout failure", { timeout: 5_000 }, async (t) => {
  const socketPath = await fakeControlSocket(t, (socket) => socket.end("response bytes"));
  const stdin = new PassThrough();
  const { stdout, fail } = stalledWritable();

  const result = runBridge(socketPath, { stdin, stdout }, 4_000);
  await waitFor(() => (stdin.destroyed ? true : undefined));
  fail(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

  const outcome = await result;
  assert.equal(outcome.kind, "broken");
  assert.equal(outcome.stream, "stdout");
});

test("output nobody reads cannot keep the bridge past its shutdown deadline", { timeout: 5_000 }, async (t) => {
  const socketPath = await fakeControlSocket(t, (socket) => socket.end("response bytes"));
  const { stdout } = stalledWritable();

  const outcome = await runBridge(socketPath, { stdin: new PassThrough(), stdout }, 300);

  assert.equal(outcome.kind, "drain-timeout");
});

test("a server that never closes after stdin ends is abandoned at the deadline", { timeout: 5_000 }, async (t) => {
  const socketPath = await fakeControlSocket(t, () => {}, { allowHalfOpen: true });
  const stdin = new PassThrough();

  const result = runBridge(socketPath, { stdin, stdout: new PassThrough() }, 300);
  stdin.end();

  assert.equal((await result).kind, "drain-timeout");
});

test("the forced exit after the deadline does not wait forever on a stuck stderr", { timeout: 5_000 }, async () => {
  const { stdout: stderr } = stalledWritable();
  stderr.write("ptys bridge: shutdown did not finish\n");
  const started = Date.now();

  const exited = new Promise((resolve) => exitAfterFlush(stderr, resolve, 200));
  const giveUp = new AbortController();

  const winner = await Promise.race([
    exited.then(() => "exited"),
    delay(3_000, "still waiting", { signal: giveUp.signal }).catch(() => "cancelled"),
  ]);
  giveUp.abort();
  assert.equal(winner, "exited");
  assert.ok(Date.now() - started >= 150, "exited before the grace period on a stderr that never flushed");
});

test("the forced exit happens as soon as stderr has flushed", { timeout: 5_000 }, async () => {
  const started = Date.now();

  await new Promise((resolve) => exitAfterFlush(new PassThrough(), resolve, 2_000));

  assert.ok(Date.now() - started < 1_000, "waited for the grace period although stderr had flushed");
});
