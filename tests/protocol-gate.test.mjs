import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_MINOR, PROTOCOL_VERSION } from "@pty-server/protocol";
import { isolatedHome, ptysEnvironment, runCli as runPtysCli } from "./helpers.mjs";

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");
const CLI_LEVEL = `${PROTOCOL_VERSION}.${PROTOCOL_MINOR}`;
const SUPPORTED = { protocol: PROTOCOL_VERSION, protocolMinor: PROTOCOL_MINOR };
const LEGACY = { protocol: PROTOCOL_VERSION };

const SESSION = {
  id: "5e55a0e1-0000-4000-8000-000000000000",
  workspaceId: "workspace",
  cmd: "sleep",
  args: ["1"],
  env: {},
  cols: 80,
  rows: 24,
  createdAt: 0,
  pid: 1,
  cwd: "/stub-cwd",
};

function temporaryDirectory(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function startStub(t, info, listenArgs) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ line: `${request.method} ${request.url}`, body: body.length === 0 ? undefined : JSON.parse(body) });
      const reply = request.url === "/v1/info"
        ? { version: "0.0.0", serverId: "stub", uptime: 0, sessions: 1, user: "stub", workspaces: 0, ...info }
        : request.method === "POST" ? SESSION : [SESSION];
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(...listenArgs, () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return {
    requests,
    lines: () => requests.map((request) => request.line),
    reset: () => { requests.length = 0; },
    address: () => `127.0.0.1:${server.address().port}`,
  };
}

const refusals = [
  { name: "legacy", info: LEGACY, message: `ptys: server protocol ${PROTOCOL_VERSION}.0 does not support runners; upgrade or restart ptys on the server host` },
  { name: "older major", info: { protocol: PROTOCOL_VERSION - 1, protocolMinor: 5 }, message: `ptys: server speaks protocol ${PROTOCOL_VERSION - 1}.5, this CLI speaks ${CLI_LEVEL}; upgrade or restart ptys on the server host` },
  { name: "newer major", info: { protocol: PROTOCOL_VERSION + 1, protocolMinor: 0 }, message: `ptys: server speaks protocol ${PROTOCOL_VERSION + 1}.0, this CLI speaks ${CLI_LEVEL}; upgrade this ptys CLI` },
];

for (const refusal of refusals) {
  test(`start and run refuse a ${refusal.name} server after GET /v1/info alone`, async (t) => {
    const stub = await startStub(t, refusal.info, [0, "127.0.0.1"]);
    const home = temporaryDirectory(t, "ptys-gate-home-");
    for (const command of ["start", "run"]) {
      for (const extra of [[], ["--cwd", "sub"], ["--workspace", "shop"]]) {
        stub.reset();
        const result = await runPtysCli(cliPath, [command, "--server", stub.address(), ...extra, "--", "sleep", "1"], { home });
        assert.notEqual(result.code, 0, `${command} ${extra.join(" ")}`);
        assert.ok(result.stderr.includes(refusal.message), result.stderr);
        assert.deepEqual(stub.lines(), ["GET /v1/info"]);
      }
    }
  });
}

test("over the control socket the refusal names the restart command for the instance that answered", async (t) => {
  const socketDirectory = temporaryDirectory(t, "ptys-gate-sock-");
  const home = temporaryDirectory(t, "ptys-gate-home-");
  const env = { PTYS_SOCKET_DIR: socketDirectory };
  await startStub(t, LEGACY, [join(socketDirectory, "default.sock")]);
  await startStub(t, LEGACY, [join(socketDirectory, "work.sock")]);

  const plain = await runPtysCli(cliPath, ["start", "--", "sleep", "1"], { home, env });
  assert.notEqual(plain.code, 0);
  assert.ok(plain.stderr.includes("if you just upgraded ptys, run `ptys server restart`\n"), plain.stderr);

  const named = await runPtysCli(cliPath, ["run", "--instance", "work", "--", "sleep", "1"], { home, env });
  assert.notEqual(named.code, 0);
  assert.ok(named.stderr.includes("run `ptys server restart --instance work`"), named.stderr);
});

test("commands outside the gate keep working against a legacy server", async (t) => {
  const stub = await startStub(t, LEGACY, [0, "127.0.0.1"]);
  const home = temporaryDirectory(t, "ptys-gate-home-");
  const listed = await runPtysCli(cliPath, ["list", "--server", stub.address()], { home });
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(listed.stdout.includes(SESSION.id.slice(0, 8)));
  assert.ok(listed.stdout.includes(SESSION.cwd));
  assert.deepEqual(stub.lines(), ["GET /v1/sessions"]);
});

test("a supported server receives one session request whose cwd follows the transport", async (t) => {
  const tcp = await startStub(t, SUPPORTED, [0, "127.0.0.1"]);
  const socketDirectory = temporaryDirectory(t, "ptys-gate-sock-");
  const socket = await startStub(t, SUPPORTED, [join(socketDirectory, "default.sock")]);
  const client = realpathSync(temporaryDirectory(t, "ptys-gate-client-"));
  const home = temporaryDirectory(t, "ptys-gate-home-");

  const sessionBody = async (stub, args, env = {}) => {
    stub.reset();
    const result = await runPtysCli(cliPath, ["start", ...args, "--", "sleep", "1"], { home, env, cwd: client });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(stub.lines(), ["GET /v1/info", "POST /v1/sessions"]);
    return stub.requests[1].body;
  };

  const overTcp = ["--server", tcp.address()];
  const rooted = await sessionBody(tcp, overTcp);
  assert.equal(rooted.cwd, undefined);
  assert.equal(rooted.workspaceId, undefined);
  assert.equal((await sessionBody(tcp, [...overTcp, "--cwd", "sub"])).cwd, "sub");
  assert.equal((await sessionBody(tcp, ["--cwd", "sub"], { PTYS_SERVER: tcp.address() })).cwd, "sub");

  const onSocket = { PTYS_SOCKET_DIR: socketDirectory };
  assert.equal((await sessionBody(socket, [], onSocket)).cwd, client);
  assert.equal((await sessionBody(socket, ["--cwd", "sub"], onSocket)).cwd, join(client, "sub"));
  assert.equal((await sessionBody(socket, ["--cwd", "/elsewhere"], onSocket)).cwd, "/elsewhere");
});

test("over the control socket a deleted working directory fails before any request unless --cwd is absolute", async (t) => {
  const socketDirectory = temporaryDirectory(t, "ptys-gate-sock-");
  const stub = await startStub(t, SUPPORTED, [join(socketDirectory, "default.sock")]);
  const home = isolatedHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const startFromDeletedDirectory = (args) => new Promise((resolve) => {
    const doomed = mkdtempSync(join(tmpdir(), "ptys-gate-doomed-"));
    const proc = spawn(
      "sh",
      ["-c", 'cd "$1" && rmdir "$1" && shift && exec "$@"', "sh", doomed, process.execPath, cliPath, "start", ...args, "--", "sleep", "1"],
      { env: ptysEnvironment(home, { PTYS_SOCKET_DIR: socketDirectory }), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    proc.stderr.on("data", (chunk) => { stderr += chunk; });
    proc.on("close", (code) => resolve({ code, stderr }));
  });

  const relative = await startFromDeletedDirectory([]);
  assert.notEqual(relative.code, 0);
  assert.match(relative.stderr, /ptys: current directory no longer exists; pass --cwd/);
  assert.deepEqual(stub.lines(), []);

  const absolute = await startFromDeletedDirectory(["--cwd", "/elsewhere"]);
  assert.equal(absolute.code, 0, absolute.stderr);
  assert.equal(stub.requests.at(-1).body.cwd, "/elsewhere");
});
