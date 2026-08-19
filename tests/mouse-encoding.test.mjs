import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { registerTypeScriptResolution } from "./helpers.mjs";

registerTypeScriptResolution();

const { MouseEncodingModes } = await import("../src/server/mouse-encoding.ts");
const { PtySession } = await import("../src/server/session.ts");

const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/headless");

function track(data) {
  const term = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
  const modes = new MouseEncodingModes(term);
  return new Promise((resolve) => {
    term.write(data, () => resolve({ term, modes }));
  });
}

test("records the SGR encoding mode the application enabled", async () => {
  const { term, modes } = await track("\x1b[?1006h\x1b[?1003h");
  assert.equal(modes.serialize(), "\x1b[?1006h");
  assert.equal(term.modes.mouseTrackingMode, "any");
});

test("tracking without an encoding mode records nothing", async () => {
  const { term, modes } = await track("\x1b[?1000h");
  assert.equal(modes.serialize(), "");
  assert.equal(term.modes.mouseTrackingMode, "vt200");
});

test("records 1005, 1015 and 1016 in the order the application set them", async () => {
  const { modes } = await track("\x1b[?1005h\x1b[?1016h\x1b[?1006h\x1b[?1015h");
  assert.equal(modes.serialize(), "\x1b[?1005h\x1b[?1016h\x1b[?1006h\x1b[?1015h");
});

test("re-enabling a mode moves it to the end so the last one set wins", async () => {
  const { modes } = await track("\x1b[?1006h\x1b[?1016h\x1b[?1006h");
  assert.equal(modes.serialize(), "\x1b[?1016h\x1b[?1006h");
});

test("a disabled encoding mode is dropped", async () => {
  const { modes } = await track("\x1b[?1006h\x1b[?1003h\x1b[?1006l\x1b[?1003l");
  assert.equal(modes.serialize(), "");
});

test("modes set in one CSI with several parameters are all recorded", async () => {
  const { modes } = await track("\x1b[?1003;1006h");
  assert.equal(modes.serialize(), "\x1b[?1006h");
});

test("RIS clears the recorded encoding modes", async () => {
  const { term, modes } = await track("\x1b[?1006h\x1b[?1003h\x1bc");
  assert.equal(modes.serialize(), "");
  assert.equal(term.modes.mouseTrackingMode, "none");
});

test("PtySession snapshots the encoding mode ahead of the serialized tracking mode", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ptys-mouse-encoding-"));
  const session = new PtySession({
    id: "mouse-encoding",
    workspaceId: "workspace",
    cwd,
    cmd: "sh",
    args: ["-c", "printf '\\033[?1006h\\033[?1003hready\\n'; sleep 5"],
    cols: 80,
    rows: 24,
  });
  let output = "";
  let resolveOutput;
  const ready = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`timed out waiting for PTY output: ${output}`)), 2000);
    resolveOutput = () => {
      clearTimeout(deadline);
      resolve();
    };
  });
  const unsubscribe = session.onData((chunk) => {
    output += chunk;
    if (output.includes("ready")) resolveOutput();
  });

  try {
    await ready;
    const text = await session.snapshot();
    assert.match(text, /^\x1b\[\?1006h/);
    assert.ok(text.includes("\x1b[?1003h"), `snapshot missing tracking mode: ${JSON.stringify(text)}`);
    assert.ok(
      text.indexOf("\x1b[?1006h") < text.indexOf("\x1b[?1003h"),
      `encoding mode must precede tracking mode: ${JSON.stringify(text)}`,
    );
  } finally {
    unsubscribe();
    session.kill();
    rmSync(cwd, { recursive: true, force: true });
  }
});
