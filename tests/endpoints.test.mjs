import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTypeScriptResolution } from "./helpers.mjs";

registerTypeScriptResolution();

const { parseProcNetTcp, parseParentPid, sessionIdFromEnviron } = await import("../src/server/endpoints/proc-listeners.ts");
const { OutputUrlScanner } = await import("../src/server/endpoints/output-urls.ts");
const {
  EndpointTracker,
  BOOT_SCAN_OFFSETS_MS,
  IDLE_SCAN_INTERVAL_MS,
  MIN_OUTPUT_SCAN_INTERVAL_MS,
  OUTPUT_SCAN_DELAY_MS,
  URL_ONLY_GRACE_MS,
} = await import("../src/server/endpoints/endpoint-tracker.ts");

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";

test("parseProcNetTcp keeps only listening IPv4 sockets with their address, port and inode", () => {
  const content = TCP_HEADER
    + "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0\n"
    + "   1: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4343 1 0 100 0 0 10 0\n"
    + "   2: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 4444 1 0 100 0 0 10 0\n";
  assert.deepEqual(parseProcNetTcp(content, 4), [
    { inode: "4242", address: "127.0.0.1", port: 8080 },
    { inode: "4343", address: "0.0.0.0", port: 5173 },
  ]);
});

test("parseProcNetTcp decodes IPv6 wildcard and loopback addresses", () => {
  const content = TCP_HEADER
    + "   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51 1 0\n"
    + "   1: 00000000000000000000000001000000:2382 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 52 1 0\n"
    + "   2: 0000000000000000FFFF00000100007F:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 53 1 0\n";
  assert.deepEqual(parseProcNetTcp(content, 6), [
    { inode: "51", address: "::", port: 5173 },
    { inode: "52", address: "::1", port: 9090 },
    { inode: "53", address: "::ffff:7f00:1", port: 80 },
  ]);
});

test("parseParentPid reads the field after a command name that contains spaces and parentheses", () => {
  assert.equal(parseParentPid("4321 (node (vite) dev) S 1234 4321 1234 0 -1"), 1234);
  assert.equal(parseParentPid("1 (init) S 0 1 1"), undefined);
});

test("sessionIdFromEnviron finds the session id among NUL-separated variables", () => {
  const environ = Buffer.from("HOME=/home/u\0PTYS_SESSION_ID=abc-123\0PATH=/bin\0");
  assert.equal(sessionIdFromEnviron(environ), "abc-123");
  assert.equal(sessionIdFromEnviron(Buffer.from("HOME=/home/u\0")), undefined);
});

test("OutputUrlScanner joins a URL split across chunks and strips colour escapes", () => {
  const scanner = new OutputUrlScanner();
  assert.deepEqual(scanner.feed("  Local:   http://localhost:\x1b[1m51"), []);
  const urls = scanner.feed("73\x1b[22m/\r\n");
  assert.deepEqual(urls.map((url) => url.href), ["http://localhost:5173/"]);
});

test("OutputUrlScanner ignores URLs on other hosts and trims trailing punctuation", () => {
  const scanner = new OutputUrlScanner();
  const urls = scanner.feed("see https://docs.example.com/x. Serving on (http://0.0.0.0:8000/).\n");
  assert.deepEqual(urls.map((url) => url.href), ["http://0.0.0.0:8000/"]);
});

test("OutputUrlScanner rejects non-http schemes", () => {
  const scanner = new OutputUrlScanner();
  assert.deepEqual(scanner.feed("postgres://localhost:5432/db ftp://localhost/\n"), []);
});

class FakeSessions {
  callbacks = new Set();
  onCreate(callback) {
    this.callbacks.add(callback);
    return () => this.callbacks.delete(callback);
  }
  create(session) {
    for (const callback of this.callbacks) callback(session);
    return session;
  }
}

class FakeSession {
  constructor(id, pid) {
    this.id = id;
    this.pid = pid;
    this.endpoints = [];
    this.updates = [];
    this.dataCallbacks = new Set();
    this.exitCallbacks = new Set();
  }
  onData(callback) {
    this.dataCallbacks.add(callback);
    return () => this.dataCallbacks.delete(callback);
  }
  onExit(callback) {
    this.exitCallbacks.add(callback);
    return () => this.exitCallbacks.delete(callback);
  }
  setEndpoints(endpoints) {
    this.endpoints = endpoints;
    this.updates.push(endpoints);
  }
  print(text) {
    for (const callback of this.dataCallbacks) callback(text, 1);
  }
  exit() {
    for (const callback of [...this.exitCallbacks]) callback({ code: 0, at: Date.now() });
  }
}

class FakeScanner {
  scans = [];
  ports = new Set();
  owned = new Map();
  async scan(sessions) {
    this.scans.push({ at: Date.now(), sessions });
    return { ports: new Set([...this.ports, ...[...this.owned.values()].flatMap((ports) => [...ports.keys()])]), owned: this.owned };
  }
  listen(sessionId, port, bind = ["0.0.0.0"]) {
    const ports = this.owned.get(sessionId) ?? new Map();
    ports.set(port, bind);
    this.owned.set(sessionId, ports);
  }
  close(sessionId, port) {
    this.owned.get(sessionId)?.delete(port);
  }
}

const TICK_MS = 100;

async function advance(t, ms) {
  for (let elapsed = 0; elapsed < ms; elapsed += TICK_MS) {
    t.mock.timers.tick(Math.min(TICK_MS, ms - elapsed));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function setup(t, scanner = new FakeScanner()) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const sessions = new FakeSessions();
  const tracker = new EndpointTracker(sessions, scanner);
  t.after(() => tracker.close());
  const session = sessions.create(new FakeSession("s1", 100));
  return { sessions, tracker, session, scanner };
}

test("boot scans run at the backoff offsets, then fall back to the idle interval", async (t) => {
  const { scanner } = setup(t);
  const start = Date.now();
  await advance(t, BOOT_SCAN_OFFSETS_MS.at(-1));
  assert.deepEqual(scanner.scans.map((scan) => scan.at - start), [...BOOT_SCAN_OFFSETS_MS]);
  await advance(t, IDLE_SCAN_INTERVAL_MS);
  assert.equal(scanner.scans.length, BOOT_SCAN_OFFSETS_MS.length + 1);
  assert.deepEqual(scanner.scans[0].sessions, [{ id: "s1", pid: 100 }]);
});

test("a port opened a few seconds after boot is published at the next boot scan", async (t) => {
  const { session, scanner } = setup(t);
  await advance(t, 2000);
  assert.deepEqual(session.endpoints, []);
  scanner.listen("s1", 5173);
  await advance(t, 2000);
  assert.deepEqual(session.endpoints.map(({ port, bind, source }) => ({ port, bind, source })), [
    { port: 5173, bind: ["0.0.0.0"], source: "socket" },
  ]);
});

test("several ports keep first-seen order and an output URL upgrades the matching socket entry", async (t) => {
  const { session, scanner } = setup(t);
  scanner.listen("s1", 24678);
  await advance(t, 1000);
  scanner.listen("s1", 5173);
  await advance(t, 1000);
  session.print("  Local: http://localhost:5173/\n");
  assert.deepEqual(session.endpoints.map(({ port, url, source }) => ({ port, url, source })), [
    { port: 24678, url: undefined, source: "socket" },
    { port: 5173, url: "http://localhost:5173/", source: "output" },
  ]);
});

test("a printed URL is published immediately, before any scan", (t) => {
  const { session, scanner } = setup(t);
  session.print("ready on http://127.0.0.1:3000/app\n");
  assert.equal(scanner.scans.length, 0);
  assert.deepEqual(session.endpoints.map(({ port, url, source, bind }) => ({ port, url, source, bind })), [
    { port: 3000, url: "http://127.0.0.1:3000/app", source: "output", bind: [] },
  ]);
});

test("a reported URL replaces a printed one, and later output does not override it", (t) => {
  const { session, tracker } = setup(t);
  session.print("http://localhost:3000/\n");
  assert.equal(tracker.report("s1", new URL("https://localhost:3000/admin")), true);
  session.print("http://localhost:3000/other\n");
  assert.deepEqual(session.endpoints.map(({ url, source }) => ({ url, source })), [
    { url: "https://localhost:3000/admin", source: "reported" },
  ]);
  assert.equal(tracker.report("missing", new URL("http://localhost:1/")), false);
});

test("output schedules a debounced scan, at most one per interval", async (t) => {
  const { session, scanner } = setup(t);
  await advance(t, BOOT_SCAN_OFFSETS_MS.at(-1) + MIN_OUTPUT_SCAN_INTERVAL_MS);
  const before = scanner.scans.length;
  const start = Date.now();
  session.print("compiling\n");
  session.print("still compiling\n");
  await advance(t, OUTPUT_SCAN_DELAY_MS);
  assert.equal(scanner.scans.length, before + 1);
  assert.equal(scanner.scans.at(-1).at - start, OUTPUT_SCAN_DELAY_MS);
  session.print("done\n");
  await advance(t, OUTPUT_SCAN_DELAY_MS);
  assert.equal(scanner.scans.length, before + 1);
  await advance(t, MIN_OUTPUT_SCAN_INTERVAL_MS - OUTPUT_SCAN_DELAY_MS);
  assert.equal(scanner.scans.length, before + 2);
});

test("a closed port survives one missed scan and is removed after the second", async (t) => {
  const { session, scanner } = setup(t);
  scanner.listen("s1", 8080);
  await advance(t, 1000);
  assert.equal(session.endpoints.length, 1);
  scanner.close("s1", 8080);
  await advance(t, 1000);
  assert.equal(session.endpoints.length, 1);
  scanner.listen("s1", 8080);
  await advance(t, 2000);
  assert.equal(session.endpoints.length, 1);
  scanner.close("s1", 8080);
  await advance(t, 4000);
  await advance(t, 8000);
  assert.deepEqual(session.endpoints, []);
});

test("a printed URL nobody listens on is dropped only after the grace period", async (t) => {
  const { session } = setup(t);
  session.print("old log line http://localhost:4000/\n");
  await advance(t, 8000);
  assert.equal(session.endpoints.length, 1, "three missed scans inside the grace period keep it");
  await advance(t, BOOT_SCAN_OFFSETS_MS.at(-1) - 8000);
  assert.ok(Date.now() - 1_000_000 >= URL_ONLY_GRACE_MS);
  assert.deepEqual(session.endpoints, []);
});

test("a printed URL whose port another process listens on is kept", async (t) => {
  const { session, scanner } = setup(t);
  scanner.ports.add(8081);
  session.print("proxied on http://localhost:8081/\n");
  await advance(t, BOOT_SCAN_OFFSETS_MS.at(-1) + IDLE_SCAN_INTERVAL_MS);
  assert.equal(session.endpoints.length, 1);
});

test("exit clears the endpoints and stops scanning", async (t) => {
  const { session, scanner } = setup(t);
  scanner.listen("s1", 5173);
  await advance(t, 1000);
  assert.equal(session.endpoints.length, 1);
  session.exit();
  assert.deepEqual(session.endpoints, []);
  const scans = scanner.scans.length;
  await advance(t, IDLE_SCAN_INTERVAL_MS * 2);
  assert.equal(scanner.scans.length, scans);
});

test("an unchanged scan does not publish again", async (t) => {
  const { session, scanner } = setup(t);
  scanner.listen("s1", 5173);
  await advance(t, BOOT_SCAN_OFFSETS_MS.at(-1));
  assert.equal(session.updates.length, 1);
});

test("without a scanner, output and reports still work and nothing is scheduled", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const sessions = new FakeSessions();
  const tracker = new EndpointTracker(sessions, undefined);
  t.after(() => tracker.close());
  const session = sessions.create(new FakeSession("s1", 100));
  session.print("http://localhost:5173/\n");
  assert.equal(session.endpoints.length, 1);
});

test("ProcListenerScanner attributes a listening socket through the process tree and reports every host port", { skip: process.platform !== "linux" }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { ProcListenerScanner } = await import("../src/server/endpoints/proc-listeners.ts");
  const { getPort, waitFor } = await import("./helpers.mjs");
  const port = await getPort();
  const child = spawn(process.execPath, ["-e", `require('net').createServer().listen(${port}, '127.0.0.1', () => console.log('up'))`], {
    env: { ...process.env, PTYS_SESSION_ID: undefined },
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  await waitFor(() => (stdout.includes("up") ? true : undefined));

  const scanner = new ProcListenerScanner();
  const host = await scanner.scan([{ id: "tree", pid: child.pid }]);
  assert.ok(host.ports.has(port));
  assert.deepEqual(host.owned.get("tree")?.get(port), ["127.0.0.1"]);
  const foreign = await new ProcListenerScanner().scan([{ id: "other", pid: 1 << 30 }]);
  assert.equal(foreign.owned.get("other"), undefined);
  assert.ok(foreign.ports.has(port));
});
