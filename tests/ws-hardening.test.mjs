import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { getPort, isolatedHome, startPtysProcess, waitForListening } from "./helpers.mjs";

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");

async function startServer(t, token) {
  const port = await getPort();
  const handle = startPtysProcess(t, cliPath, ["server", "--listen", `127.0.0.1:${port}`, "--token", token], {
    home: isolatedHome("ptys-ws-hardening-home-"),
  });
  await waitForListening(handle);
  return { port, handle };
}

function upgrade(port, path, token, afterHandshake) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\n`
        + "Connection: Upgrade\r\nUpgrade: websocket\r\n"
        + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let received = Buffer.alloc(0);
    let handshakeDone = false;
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (!handshakeDone && received.includes("\r\n\r\n")) {
        handshakeDone = true;
        if (afterHandshake !== undefined) socket.write(afterHandshake);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(received.toString("latin1")));
    setTimeout(() => socket.destroy(), 2000).unref();
  });
}

function createSession(port, token) {
  return fetch(`http://127.0.0.1:${port}/v1/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ cmd: "cat", args: [], env: {}, cols: 80, rows: 24 }),
  }).then((response) => response.json());
}

function readyFrame(port, sessionId, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/sessions/${sessionId}/attach`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(data.toString());
      if (message.t === "ready") {
        ws.close();
        resolve(message);
      }
    });
    ws.on("error", reject);
  });
}

test("a session id that is not valid percent-encoding is refused, not thrown", async (t) => {
  const token = "ws-hardening-token";
  const { port, handle } = await startServer(t, token);

  for (const path of ["/v1/sessions/%/attach", "/v1/sessions/%ZZ/attach", "/v1/sessions/%E0%A4%A/attach"]) {
    const response = await upgrade(port, path, token);
    assert.match(response, /^HTTP\/1\.1 404 /, path);
  }

  assert.equal(handle.proc.exitCode, null);
  const session = await createSession(port, token);
  assert.equal((await readyFrame(port, session.id, token)).sessionId, session.id);
});

test("a WebSocket frame the receiver rejects kills only that connection", async (t) => {
  const token = "ws-hardening-frame-token";
  const { port, handle } = await startServer(t, token);
  const session = await createSession(port, token);

  const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69]);
  const response = await upgrade(port, `/v1/sessions/${session.id}/attach`, token, unmasked);
  assert.match(response, /^HTTP\/1\.1 101 /);

  assert.equal(handle.proc.exitCode, null);
  assert.equal((await readyFrame(port, session.id, token)).sessionId, session.id);
});
