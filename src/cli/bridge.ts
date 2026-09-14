import { connect } from "node:net";
import type { Readable, Writable } from "node:stream";

export const DRAIN_TIMEOUT_MS = 30_000;

const STDERR_FLUSH_GRACE_MS = 1_000;

export function exitAfterFlush(stream: Writable, exit: () => void, graceMs = STDERR_FLUSH_GRACE_MS): void {
  setTimeout(exit, graceMs).unref();
  stream.write("", () => exit());
}

export type BridgeStream = "stdin" | "stdout" | "socket";

export type BridgeOutcome =
  | { kind: "closed" }
  | { kind: "unreachable"; error: NodeJS.ErrnoException }
  | { kind: "broken"; stream: BridgeStream; error: Error }
  | { kind: "drain-timeout" };

export interface BridgeStdio {
  stdin: Readable;
  stdout: Writable;
}

export function runBridge(socketPath: string, { stdin, stdout }: BridgeStdio, drainTimeoutMs = DRAIN_TIMEOUT_MS): Promise<BridgeOutcome> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let connected = false;
    let closing = false;
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;

    function settle(outcome: BridgeOutcome): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(outcome);
    }

    function startDeadline(): void {
      deadline ??= setTimeout(() => {
        close({ kind: "drain-timeout" });
        settle({ kind: "drain-timeout" });
      }, drainTimeoutMs);
    }

    function stdoutFailed(error: Error): void {
      const outcome: BridgeOutcome = { kind: "broken", stream: "stdout", error };
      close(outcome);
      settle(outcome);
    }

    function close(outcome: BridgeOutcome): void {
      if (closing) return;
      closing = true;
      stdin.unpipe(socket);
      socket.unpipe(stdout);
      socket.destroy();
      stdin.destroy();
      if (outcome.kind === "broken" && outcome.stream === "stdout") return;
      startDeadline();
      stdout.write(Buffer.alloc(0), (error) => (error ? stdoutFailed(error) : settle(outcome)));
    }

    socket.once("connect", () => {
      connected = true;
      socket.pipe(stdout, { end: false });
      stdin.pipe(socket);
    });
    socket.once("end", () => close({ kind: "closed" }));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      close(connected ? { kind: "broken", stream: "socket", error } : { kind: "unreachable", error });
    });
    stdin.once("end", startDeadline);
    stdin.on("error", (error) => close({ kind: "broken", stream: "stdin", error }));
    stdout.on("error", stdoutFailed);
  });
}
