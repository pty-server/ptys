import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedHome, pickPort, runCli as runPtysCli, startPtysProcess, waitFor, waitForListening } from "./helpers.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = join(projectRoot, "dist", "cli.js");

function runCli(args, home, options = {}) {
  return runPtysCli(cliPath, args, { home, ...options });
}

async function postJson(port, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function getJson(port, path) {
  return (await fetch(`http://127.0.0.1:${port}${path}`)).json();
}

async function startedSession(home, args, options = {}) {
  const started = await runCli(["start", ...args], home, options);
  assert.equal(started.code, 0, started.stderr);
  const id = /started session (\S+)/.exec(started.stdout)?.[1];
  const listed = await runCli(["list", "--json"], home);
  assert.equal(listed.code, 0, listed.stderr);
  return JSON.parse(listed.stdout).find((session) => session.id === id);
}

function waitExit(proc) {
  return new Promise((resolve) => proc.on("close", resolve));
}

async function withServer(t, callback, extraArgs = []) {
  const home = isolatedHome();
  const port = pickPort();
  const handle = startPtysProcess(t, cliPath, ["server", "--no-auth", "--listen", `127.0.0.1:${port}`, ...extraArgs], { home });
  try {
    await waitForListening(handle);
    await callback({ home, port });
  } finally {
    const exited = waitExit(handle.proc);
    handle.proc.kill();
    await exited;
    rmSync(home, { recursive: true, force: true });
  }
}

test("run creates a session and attaches its output", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const result = await runCli(["run", "--server", `127.0.0.1:${port}`, "--", "echo", "hello"], home);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /hello/);
    assert.match(result.stderr, /ptys: session [0-9a-f-]+/);
  });
});

test("run returns the session exit code", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const result = await runCli(["run", "--server", `127.0.0.1:${port}`, "--", "sh", "-c", "exit 3"], home);
    assert.equal(result.code, 3, result.stderr);
  });
});

test("run works with no -- separator at all", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const result = await runCli(["run", "--server", `127.0.0.1:${port}`, "echo", "hello"], home);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /hello/);
    assert.match(result.stderr, /ptys: session [0-9a-f-]+/);
  });
});

test("session creation without a workspace or command lands in the default runner at the server user's home", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const created = await postJson(port, "/v1/sessions", { cols: 80, rows: 24 });
    assert.equal(created.status, 200);
    assert.equal(typeof created.body.cmd, "string");
    assert.ok(created.body.cmd.length > 0);
    assert.equal(created.body.cwd, realpathSync(home));

    const workspaces = await getJson(port, "/v1/workspaces");
    assert.equal(workspaces.length, 1);
    assert.equal(created.body.workspaceId, workspaces[0].id);
    assert.equal(workspaces[0].kind, "runner");
    assert.equal(workspaces[0].name, "default");
    assert.equal(workspaces[0].realpath, realpathSync(home));

    const info = await getJson(port, "/v1/info");
    assert.equal(info.protocol, 1);
    assert.equal(info.protocolMinor, 3);
  });
});

test("start without a command uses the default shell", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const started = await runCli(["start", "--server", `127.0.0.1:${port}`], home);
    assert.equal(started.code, 0, started.stderr);

    const listed = await runCli(["list", "--server", `127.0.0.1:${port}`, "--json"], home);
    assert.equal(listed.code, 0, listed.stderr);
    const sessions = JSON.parse(listed.stdout);
    assert.equal(sessions.length, 1);
    assert.equal(typeof sessions[0].cmd, "string");
    assert.ok(sessions[0].cmd.length > 0);
  });
});

test("rename updates a session name", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const server = `127.0.0.1:${port}`;
    const started = await runCli(["start", "--server", server, "--", "sleep", "1"], home);
    assert.equal(started.code, 0, started.stderr);
    const sessionId = /started session (\S+)/.exec(started.stdout)?.[1];
    assert.ok(sessionId, `expected session id in: ${started.stdout}`);

    const renamed = await runCli(["rename", "--server", server, sessionId, "editor"], home);
    assert.equal(renamed.code, 0, renamed.stderr);
    assert.match(renamed.stdout, /renamed session .* to editor/);

    const listed = await runCli(["list", "--server", server, "--json"], home);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(JSON.parse(listed.stdout).find((session) => session.id === sessionId)?.name, "editor");
  });
});

test("a session moves to another workspace without restarting, and only into one that exists", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ptys-session-move-"));
  try {
    await withServer(t, async ({ port }) => {
      const patch = async (id, body) => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/sessions/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      };
      const project = (await postJson(port, "/v1/workspaces", { path: directory })).body;
      const runner = (await postJson(port, "/v1/workspaces", { path: directory, kind: "runner" })).body;
      const session = (await postJson(port, "/v1/sessions", { workspaceId: project.id, cmd: "sleep", args: ["30"], cols: 80, rows: 24 })).body;

      const moved = await patch(session.id, { workspaceId: runner.id });
      assert.equal(moved.status, 200);
      assert.equal(moved.body.workspaceId, runner.id);
      assert.equal(moved.body.pid, session.pid);
      assert.equal(moved.body.exited, undefined);
      assert.deepEqual((await getJson(port, `/v1/sessions?workspaceId=${runner.id}`)).map((listed) => listed.id), [session.id]);
      assert.deepEqual(await getJson(port, `/v1/sessions?workspaceId=${project.id}`), []);

      assert.deepEqual(await patch(session.id, { name: "lost", workspaceId: "missing" }), { status: 404, body: { error: "workspace not found" } });
      assert.deepEqual(await patch("missing", { workspaceId: project.id }), { status: 404, body: { error: "session not found" } });
      assert.deepEqual(await patch(session.id, {}), { status: 400, body: { error: "name or workspaceId is required" } });
      const unchanged = await getJson(port, `/v1/sessions/${session.id}`);
      assert.equal(unchanged.workspaceId, runner.id);
      assert.equal(unchanged.name, "sleep");
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI help documents --workspace and the session list shows each session's directory", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const startHelp = await runCli(["start", "--help"], home);
    assert.equal(startHelp.code, 0, startHelp.stderr);
    assert.match(startHelp.stdout, /--workspace/);
    assert.match(startHelp.stdout, /starting directory/);

    const serverHelp = await runCli(["server", "--help"], home);
    assert.equal(serverHelp.code, 0, serverHelp.stderr);
    assert.match(serverHelp.stdout, /run \[options\]/);

    const started = await runCli(["start", "--server", `127.0.0.1:${port}`, "--", "sleep", "1"], home);
    assert.equal(started.code, 0, started.stderr);
    const listed = await runCli(["list", "--server", `127.0.0.1:${port}`], home);
    assert.equal(listed.code, 0, listed.stderr);
    assert.doesNotMatch(listed.stdout.split("\n", 1)[0], /workspace/i);
    assert.match(listed.stdout, /DIRECTORY/);
    assert.ok(listed.stdout.includes(realpathSync(home)));
    assert.match(listed.stdout, /STATUS/);
  });
});

test("human-readable session list strips terminal control characters", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const server = `127.0.0.1:${port}`;
    const name = "red\x1b[31m\nline";
    const started = await runCli(["start", "--server", server, "--name", name, "--", "sleep", "1"], home);
    assert.equal(started.code, 0, started.stderr);

    const listed = await runCli(["list", "--server", server], home);
    assert.equal(listed.code, 0, listed.stderr);
    assert.doesNotMatch(listed.stdout, /\x1b/);
    assert.match(listed.stdout, /red\[31mline/);
    assert.equal(listed.stdout.trimEnd().split("\n").length, 2);
  });
});

test("over TCP a session starts at the workspace root and a relative --cwd resolves against it", async (t) => {
  const outside = mkdtempSync(join(tmpdir(), "ptys-run-cwd-"));
  try {
    await withServer(t, async ({ home, port }) => {
      mkdirSync(join(home, "sub"));
      const server = `127.0.0.1:${port}`;
      const pwd = ["--", "sh", "-c", "pwd -P"];

      const root = await runCli(["run", "--server", server, ...pwd], home, { cwd: outside });
      assert.equal(root.code, 0, root.stderr);
      assert.ok(root.stdout.includes(realpathSync(home)), root.stdout);

      const relative = await runCli(["run", "--cwd", "sub", ...pwd], home, { cwd: outside, env: { PTYS_SERVER: server } });
      assert.equal(relative.code, 0, relative.stderr);
      assert.ok(relative.stdout.includes(realpathSync(join(home, "sub"))), relative.stdout);

      const absolute = await runCli(["run", "--server", server, "--cwd", outside, ...pwd], home);
      assert.equal(absolute.code, 0, absolute.stderr);
      assert.ok(absolute.stdout.includes(realpathSync(outside)), absolute.stdout);
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("over the control socket a session starts in the client's directory, and only --workspace groups it", async (t) => {
  const client = mkdtempSync(join(tmpdir(), "ptys-socket-client-"));
  const project = mkdtempSync(join(tmpdir(), "ptys-socket-project-"));
  mkdirSync(join(client, "sub"));
  try {
    await withServer(t, async ({ home, port }) => {
      const myapp = await postJson(port, "/v1/workspaces", { path: project, name: "myapp" });
      assert.equal(myapp.status, 200);
      const fromClient = (args) => startedSession(home, args, { cwd: client });

      const shell = await fromClient([]);
      const command = await fromClient(["--", "sleep", "5"]);
      const relative = await fromClient(["--cwd", "sub", "--", "sleep", "5"]);
      const namedInstance = await fromClient(["--instance", "default", "--", "sleep", "5"]);
      const groupedShell = await fromClient(["--workspace", "myapp"]);
      const groupedCommand = await fromClient(["--workspace", "myapp", "--", "sleep", "5"]);

      for (const session of [shell, command, namedInstance, groupedShell, groupedCommand]) {
        assert.equal(session.cwd, realpathSync(client));
      }
      assert.equal(relative.cwd, realpathSync(join(client, "sub")));

      const defaultRunner = (await getJson(port, "/v1/workspaces")).find((workspace) => workspace.kind === "runner");
      for (const session of [shell, command, relative, namedInstance]) {
        assert.equal(session.workspaceId, defaultRunner.id);
      }
      for (const session of [groupedShell, groupedCommand]) {
        assert.equal(session.workspaceId, myapp.body.id);
      }
    });
  } finally {
    rmSync(client, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("--workspace matches an exact id, then a name, then an id prefix, and never falls back", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ptys-workspace-selector-"));
  try {
    await withServer(t, async ({ home, port }) => {
      const create = async (name) => (await postJson(port, "/v1/workspaces", { path: directory, name })).body;
      const target = await create("target");
      const shadow = await create(target.id.slice(0, 8));
      await create("dup");
      await create("dup");
      const workspaceOf = async (selector) => (await startedSession(home, ["--workspace", selector, "--", "sleep", "5"])).workspaceId;

      assert.equal(await workspaceOf(target.id), target.id);
      assert.equal(await workspaceOf("target"), target.id);
      assert.equal(await workspaceOf(target.id.slice(0, 8)), shadow.id);
      assert.equal(await workspaceOf(shadow.id.slice(0, 13)), shadow.id);

      const before = (await getJson(port, "/v1/sessions")).length;
      const ambiguous = await runCli(["start", "--workspace", "dup", "--", "sleep", "5"], home);
      assert.notEqual(ambiguous.code, 0);
      assert.match(ambiguous.stderr, /Ambiguous workspace name "dup"/);
      const missing = await runCli(["start", "--workspace", "nope", "--", "sleep", "5"], home);
      assert.notEqual(missing.code, 0);
      assert.match(missing.stderr, /No workspace matches "nope"/);
      assert.equal((await getJson(port, "/v1/sessions")).length, before);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("session cwd accepts subdirectories and absolute paths and rejects missing paths and files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ptys-session-cwd-root-"));
  const outside = mkdtempSync(join(tmpdir(), "ptys-session-cwd-outside-"));
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "file"), "");
  try {
    await withServer(t, async ({ port }) => {
      const project = await postJson(port, "/v1/workspaces", { path: root });
      const runner = await postJson(port, "/v1/workspaces", { path: root, kind: "runner" });
      const session = (body) => postJson(port, "/v1/sessions", { cmd: "sleep", args: ["5"], cols: 80, rows: 24, ...body });

      const nested = await session({ workspaceId: project.body.id, cwd: "sub" });
      assert.equal(nested.status, 200, JSON.stringify(nested.body));
      assert.equal(nested.body.cwd, realpathSync(join(root, "sub")));

      for (const workspaceId of [project.body.id, runner.body.id, undefined]) {
        const elsewhere = await session({ workspaceId, cwd: outside });
        assert.equal(elsewhere.status, 200, JSON.stringify(elsewhere.body));
        assert.equal(elsewhere.body.cwd, realpathSync(outside));
      }

      const before = (await getJson(port, "/v1/sessions")).length;
      assert.deepEqual(await session({ workspaceId: project.body.id, cwd: "missing" }), { status: 400, body: { error: "cwd does not exist" } });
      assert.deepEqual(await session({ workspaceId: project.body.id, cwd: join(root, "file") }), { status: 400, body: { error: "cwd is not a directory" } });
      assert.equal((await getJson(port, "/v1/sessions")).length, before);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a workspace whose root disappeared answers 409 unless cwd names a directory", async (t) => {
  const doomed = mkdtempSync(join(tmpdir(), "ptys-session-doomed-root-"));
  const outside = mkdtempSync(join(tmpdir(), "ptys-session-survivor-"));
  try {
    await withServer(t, async ({ home, port }) => {
      const session = (body) => postJson(port, "/v1/sessions", { cmd: "sleep", args: ["5"], cols: 80, rows: 24, ...body });
      const project = await postJson(port, "/v1/workspaces", { path: doomed });
      assert.equal((await session({})).status, 200);
      rmSync(doomed, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });

      const gone = { status: 409, body: { error: "workspace root no longer exists; pass cwd" } };
      assert.deepEqual(await session({ workspaceId: project.body.id }), gone);
      assert.deepEqual(await session({}), gone);
      assert.equal((await session({ workspaceId: project.body.id, cwd: outside })).status, 200);
      assert.equal((await session({ cwd: outside })).status, 200);
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("without a usable home the default runner cannot exist, so a request without workspaceId answers 409", async (t) => {
  const outside = mkdtempSync(join(tmpdir(), "ptys-session-no-home-"));
  try {
    await withServer(t, async ({ home, port }) => {
      rmSync(home, { recursive: true, force: true });
      const session = (body) => postJson(port, "/v1/sessions", { cmd: "sleep", args: ["5"], cols: 80, rows: 24, ...body });
      const unavailable = {
        status: 409,
        body: { error: "the default workspace root, the server user's home directory, is unavailable; pass workspaceId" },
      };
      assert.deepEqual(await session({}), unavailable);
      assert.deepEqual(await session({ cwd: outside }), unavailable);
      assert.deepEqual(await getJson(port, "/v1/workspaces"), []);
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("run: ptys options before the command still parse while the command's own args pass through", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const result = await runCli(
      ["run", "--server", `127.0.0.1:${port}`, "--name", "smoke", "sh", "-c", "echo hi"],
      home,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /hi/);

    const list = await runCli(["list", "--server", `127.0.0.1:${port}`, "--json"], home);
    const sessions = JSON.parse(list.stdout);
    assert.ok(sessions.some((session) => session.name === "smoke"));
  });
});

test("run collects a command that exits immediately under zero retention", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const result = await runCli(["run", "--server", `127.0.0.1:${port}`, "--", "/bin/true"], home);
    assert.equal(result.code, 0, `${result.stderr}${result.stdout}`);
    assert.doesNotMatch(result.stderr, /No session matches/);

    const output = await runCli(["run", "--server", `127.0.0.1:${port}`, "--", "sh", "-c", "printf gone"], home);
    assert.equal(output.code, 0, output.stderr);
    assert.match(output.stdout, /gone/);
  }, ["--max-closed-sessions", "0"]);
});

test("a session attached once is reaped under zero retention", async (t) => {
  await withServer(t, async ({ home, port }) => {
    const result = await runCli(["run", "--server", `127.0.0.1:${port}`, "--", "/bin/true"], home);
    assert.equal(result.code, 0, result.stderr);
    const sessionId = /ptys: session ([0-9a-f-]+)/.exec(result.stderr)[1];

    const list = await runCli(["list", "--server", `127.0.0.1:${port}`, "--json"], home);
    assert.equal(list.code, 0, list.stderr);
    assert.deepEqual(JSON.parse(list.stdout).filter((session) => session.id === sessionId), []);
  }, ["--max-closed-sessions", "0"]);
});

test("workspace creation rejects a path that is not a directory", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ptys-workspace-file-"));
  const file = join(directory, "regular");
  writeFileSync(file, "");
  try {
    await withServer(t, async ({ port }) => {
      const post = (path) => fetch(`http://127.0.0.1:${port}/v1/workspaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });

      const notADirectory = await post(file);
      assert.equal(notADirectory.status, 400);
      assert.deepEqual(await notADirectory.json(), { error: "path is not a directory" });

      const missing = await post(join(directory, "absent"));
      assert.equal(missing.status, 400);
      assert.deepEqual(await missing.json(), { error: "path does not exist" });

      const relative = await post("relative/path");
      assert.equal(relative.status, 400);
      assert.deepEqual(await relative.json(), { error: "path must be absolute" });

      const listed = await fetch(`http://127.0.0.1:${port}/v1/workspaces`);
      assert.deepEqual(await listed.json(), []);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a workspace deletes only once no session in it is running, taking its exited sessions along", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ptys-workspace-delete-"));
  try {
    await withServer(t, async ({ port }) => {
      const remove = async (id) => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/workspaces/${id}`, { method: "DELETE" });
        return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
      };
      const project = (await postJson(port, "/v1/workspaces", { path: directory })).body;
      const neighbour = (await postJson(port, "/v1/workspaces", { path: directory })).body;
      const session = (await postJson(port, "/v1/sessions", { workspaceId: project.id, cmd: "sleep", args: ["30"], cols: 80, rows: 24 })).body;
      const bystander = (await postJson(port, "/v1/sessions", { workspaceId: neighbour.id, cmd: "sleep", args: ["30"], cols: 80, rows: 24 })).body;

      assert.deepEqual(await remove(project.id), { status: 409, body: { error: "workspace has running sessions" } });

      await fetch(`http://127.0.0.1:${port}/v1/sessions/${session.id}/signal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signal: "SIGKILL" }),
      });
      await waitFor(async () => ((await getJson(port, `/v1/sessions/${session.id}`)).exited ? true : undefined));

      assert.deepEqual(await remove(project.id), { status: 204, body: undefined });
      assert.deepEqual((await getJson(port, "/v1/workspaces")).map((workspace) => workspace.id), [neighbour.id]);
      assert.deepEqual((await getJson(port, "/v1/sessions")).map((listed) => listed.id), [bystander.id]);
      assert.deepEqual(await remove(project.id), { status: 404, body: { error: "workspace not found" } });
      assert.deepEqual(
        await postJson(port, "/v1/sessions", { workspaceId: project.id, cmd: "sleep", args: ["30"], cols: 80, rows: 24 }),
        { status: 404, body: { error: "workspace not found" } },
      );
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every workspace request creates a new workspace, even for the same directory", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ptys-workspace-twice-"));
  try {
    await withServer(t, async ({ port }) => {
      const first = await postJson(port, "/v1/workspaces", { path: directory });
      const second = await postJson(port, "/v1/workspaces", { path: directory });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.notEqual(first.body.id, second.body.id);
      for (const workspace of [first.body, second.body]) {
        assert.equal(workspace.kind, "project");
        assert.equal(workspace.name, basename(realpathSync(directory)));
        assert.equal(workspace.realpath, realpathSync(directory));
      }

      const runner = await postJson(port, "/v1/workspaces", { path: directory, kind: "runner", name: "shop" });
      assert.equal(runner.status, 200);
      assert.equal(runner.body.kind, "runner");
      assert.equal(runner.body.name, "shop");
      assert.equal((await getJson(port, "/v1/workspaces")).length, 3);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
