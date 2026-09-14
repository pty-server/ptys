import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reservePort, startPtysProcess, waitForListening } from "./helpers.mjs";

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");

test("reserved ports are distinct and below the ephemeral range, so no outgoing connection can take one", async () => {
  const reservations = [await reservePort(), await reservePort(), await reservePort()];
  try {
    const ports = reservations.map((reservation) => reservation.port);
    assert.equal(new Set(ports).size, ports.length);
    for (const port of ports) {
      assert.ok(port >= 20_000 && port < 32_768, `port ${port} is outside the test range`);
    }
  } finally {
    await Promise.all(reservations.map((reservation) => reservation.release()));
  }
});

test("waitForListening fails at once with the server's error when it exits before listening", async (t) => {
  const blocker = await reservePort();
  t.after(() => blocker.release());
  const handle = startPtysProcess(t, cliPath, ["server", "--no-auth", "--listen", `127.0.0.1:${blocker.port}`]);
  const started = Date.now();

  await assert.rejects(waitForListening(handle, 10_000), /server exited before listening: .*EADDRINUSE/);

  assert.ok(Date.now() - started < 5_000, "waited for the timeout instead of noticing the exit");
  assert.equal((await handle.exited).code, 1);
});
