import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedHome, registerTypeScriptResolution } from "./helpers.mjs";

registerTypeScriptResolution();

const { WorkspaceManager, WorkspaceRootUnavailableError } = await import("../src/server/workspace-manager.ts");

test("the default runner is rooted at the server user's home and created once", (t) => {
  const home = isolatedHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manager = new WorkspaceManager(() => home);

  const first = manager.getOrCreateDefault();
  assert.equal(first.kind, "runner");
  assert.equal(first.name, "default");
  assert.equal(first.realpath, realpathSync(home));
  assert.equal(manager.getOrCreateDefault().id, first.id);
  assert.equal(manager.list().length, 1);
});

test("deleting the default runner lets the next request recreate it under a new id", (t) => {
  const home = isolatedHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manager = new WorkspaceManager(() => home);

  const first = manager.getOrCreateDefault();
  assert.equal(manager.delete(first.id), true);
  assert.equal(manager.delete(first.id), false);
  assert.deepEqual(manager.list(), []);

  const second = manager.getOrCreateDefault();
  assert.notEqual(second.id, first.id);
  assert.equal(second.kind, "runner");
  assert.deepEqual(manager.list(), [second]);
});

test("a missing or relative home makes the default runner unavailable rather than a filesystem error", () => {
  const missing = join(tmpdir(), `ptys-missing-home-${process.pid}-${Date.now()}`);
  for (const home of [missing, "", "relative"]) {
    const manager = new WorkspaceManager(() => home);
    assert.throws(() => manager.getOrCreateDefault(), WorkspaceRootUnavailableError, JSON.stringify(home));
    assert.deepEqual(manager.list(), []);
  }
});
