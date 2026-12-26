import type { Command } from "commander";
import { ApiClient, HttpStatusError, UnauthorizedError } from "./api-client.js";
import { ClientCommand, type ClientOptions } from "./client-command.js";
import type { CommandContext } from "./command.js";
import { requireFeature, UnsupportedServerError } from "./protocol-gate.js";
import { resolveSessionId } from "./session-resolver.js";
import { MissingServerError, resolveTarget, type ServerTarget } from "./target.js";
import { plainLines, terminalSafeJson } from "./terminal-text.js";

export const SESSION_OUTPUT_EXIT = {
  met: 0,
  error: 1,
  usage: 2,
  timeout: 3,
  exited: 4,
  access_denied: 5,
  history_unavailable: 6,
} as const;

export type FailureOutcome = Exclude<keyof typeof SESSION_OUTPUT_EXIT, "met" | "timeout" | "exited">;
export type UnavailableReason = "unsupported_server" | "expired_cursor" | "foreign_cursor" | "session_removed";

export const ACCESS_EXIT_CODES_HELP = `
  ${SESSION_OUTPUT_EXIT.error}  any other failure: no server, no such session, a lost connection
  ${SESSION_OUTPUT_EXIT.usage}  invalid usage, including a malformed cursor`;

export const UNAVAILABLE_EXIT_CODES_HELP = `
  ${SESSION_OUTPUT_EXIT.access_denied}  access denied: reading needs the same access as ptys attach
  ${SESSION_OUTPUT_EXIT.history_unavailable}  history unavailable: the server is too old, the output after the cursor is no longer retained, the
     cursor belongs to another session or an earlier server run, or the session was removed`;

export class SessionOutputFailure extends Error {
  readonly outcome: FailureOutcome;
  readonly reason?: UnavailableReason;

  constructor(outcome: FailureOutcome, message: string, reason?: UnavailableReason) {
    super(message);
    this.outcome = outcome;
    this.reason = reason;
  }
}

export interface SessionOutputOptions extends ClientOptions {
  json?: boolean;
}

export function usageFailure(message: string): SessionOutputFailure {
  return new SessionOutputFailure("usage", message);
}

export function sessionRemoved(): SessionOutputFailure {
  return new SessionOutputFailure("history_unavailable", "the session was removed, so its output can no longer be read", "session_removed");
}

export function writeNotice(message: string): void {
  process.stderr.write(`ptys: ${plainLines(message)}\n`);
}

export function writeJson(value: unknown): void {
  process.stdout.write(`${terminalSafeJson(value)}\n`);
}

function describeFailure(error: unknown): SessionOutputFailure {
  if (error instanceof SessionOutputFailure) return error;
  const message = (error instanceof Error ? error.message : String(error)).replace(/^ptys: /, "");
  if (error instanceof UnsupportedServerError) return new SessionOutputFailure("history_unavailable", message, "unsupported_server");
  if (error instanceof UnauthorizedError) return new SessionOutputFailure("access_denied", message);
  if (!(error instanceof HttpStatusError)) return new SessionOutputFailure("error", message);
  if (error.status === 403) return new SessionOutputFailure("access_denied", `access denied: ${error.detail ?? message}`);
  switch (error.code) {
    case "expired_cursor":
      return new SessionOutputFailure("history_unavailable", "output after the cursor is no longer retained; read without --after for a new cursor", "expired_cursor");
    case "foreign_cursor":
      return new SessionOutputFailure("history_unavailable", "the cursor belongs to another session or an earlier server run", "foreign_cursor");
    case "session_not_found":
      return sessionRemoved();
    case "invalid_cursor":
      return usageFailure("--after is not a cursor of this session");
    default:
      return new SessionOutputFailure("error", message);
  }
}

export function reportFailure(error: unknown, json: boolean | undefined, partialResult: object = {}): void {
  const { outcome, reason, message } = describeFailure(error);
  if (json) writeJson({ ...partialResult, outcome, reason, message: plainLines(message) });
  writeNotice(message);
  process.exitCode = SESSION_OUTPUT_EXIT[outcome];
}

function tolerateClosedPipes(): void {
  process.stderr.on("error", () => {});
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") return;
    writeNotice(`cannot write output: ${error.message}`);
    process.exitCode = SESSION_OUTPUT_EXIT.error;
  });
}

function parseTarget(options: ClientOptions): ServerTarget {
  try {
    return resolveTarget(options);
  } catch (error) {
    if (error instanceof MissingServerError) throw error;
    throw usageFailure((error instanceof Error ? error.message : String(error)).replace(/^ptys: /, ""));
  }
}

export async function openSession(
  options: ClientOptions,
  selector: string,
  signal?: AbortSignal,
): Promise<{ client: ApiClient; sessionId: string }> {
  const target = parseTarget(options);
  const client = new ApiClient(target, signal);
  await requireFeature(client, target, "sessionHistory");
  return { client, sessionId: await resolveSessionId(client, undefined, selector) };
}

export abstract class SessionOutputCommand<Opts extends SessionOutputOptions> extends ClientCommand<[string], Opts> {
  protected abstract readonly help: string;

  protected abstract perform(selector: string, options: Opts): Promise<void>;

  register(program: Command): Command {
    const command = super.register(program);
    return command
      .allowExcessArguments(false)
      .addHelpText("after", this.help)
      .exitOverride((error) => {
        if (error.exitCode === 0) process.exit(0);
        const { json } = command.opts<SessionOutputOptions>();
        if (json) writeJson({ outcome: "usage", message: plainLines(error.message.replace(/^error: /, "")) });
        process.exit(SESSION_OUTPUT_EXIT.usage);
      });
  }

  async run({ args: [selector], options }: CommandContext<[string], Opts>): Promise<void> {
    tolerateClosedPipes();
    try {
      await this.perform(selector, options);
    } catch (error) {
      reportFailure(error, options.json);
    }
  }
}
