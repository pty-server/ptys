import { JSON_OPTION, type OptionSpec } from "../command.js";
import {
  ACCESS_EXIT_CODES_HELP,
  openSession,
  SESSION_OUTPUT_EXIT,
  SessionOutputCommand,
  sessionRemoved,
  UNAVAILABLE_EXIT_CODES_HELP,
  usageFailure,
  writeJson,
  writeNotice,
  type SessionOutputOptions,
} from "../session-output-command.js";
import { waitForSession, type WaitCondition, type WaitResult } from "../session-wait.js";
import { plainLines } from "../terminal-text.js";

const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_ENDPOINT_TIMEOUT_SECONDS = 60;
const MAX_SECONDS = 86_400;
const MAX_TEXT_LENGTH = 4096;
const FINISH_GRACE_MS = 1000;

const WAIT_HELP = `
Pass exactly one condition: --text, --exit, --endpoint or --quiet.

--text matches literal text in what the session printed, as ptys read --after shows it. Without --after it
covers everything still retained, about the last 1 MiB, so text printed before the wait began counts. With
--after it covers only output after that cursor. When output is dropped faster than it can be searched, the wait
goes on with the rest; if the text is not in the rest either, the result is history unavailable, not a timeout.
--exit is met by any exit status; --json reports the status.
--endpoint is met once a process of the session listens on a TCP port (seen on Linux only), or an application
reports a URL with ptys endpoint. A URL that was only printed does not count; use --text for that. The server
checks ports every 30 seconds while a session is silent, so a port can be noticed that late, and one that was
closed can still count for about a minute.
--quiet is met when nothing was printed for that long since the wait began. It says nothing about whether the
session's work is complete.
With any other condition than --text, --after only checks that the cursor is still valid for this session.

The cursor to continue from is the only thing printed to stdout; after a text match it is right behind the
match. Messages go to stderr. --json prints one object with the outcome instead.

Examples:
  ptys start --name web npm run dev && ptys wait web --text ready
  cursor=$(ptys wait web --text "build started") && ptys wait web --after "$cursor" --text "build finished"

Exit codes:
  ${SESSION_OUTPUT_EXIT.met}  the condition was met${ACCESS_EXIT_CODES_HELP}
  ${SESSION_OUTPUT_EXIT.timeout}  the timeout passed first
  ${SESSION_OUTPUT_EXIT.exited}  the session exited before the condition was met${UNAVAILABLE_EXIT_CODES_HELP}`;

export interface WaitCommandOptions extends SessionOutputOptions {
  text?: string;
  exit?: boolean;
  endpoint?: boolean;
  quiet?: string;
  after?: string;
  timeout?: string;
}

function parseSeconds(option: string, value: string): number {
  const seconds = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || seconds <= 0 || seconds > MAX_SECONDS) {
    throw usageFailure(`${option} must be a number of seconds above 0 and up to ${MAX_SECONDS}`);
  }
  return seconds;
}

function parseText(text: string): string {
  if (text.length === 0 || text.length > MAX_TEXT_LENGTH) throw usageFailure(`--text must have from 1 to ${MAX_TEXT_LENGTH} characters`);
  if (plainLines(text) !== text) {
    throw usageFailure("--text can never match a control character other than a newline; tabs are printed as spaces");
  }
  return text;
}

function parseCondition(options: WaitCommandOptions): WaitCondition {
  const conditions: WaitCondition[] = [];
  if (options.text !== undefined) conditions.push({ kind: "text", text: parseText(options.text) });
  if (options.exit) conditions.push({ kind: "exit" });
  if (options.endpoint) conditions.push({ kind: "endpoint" });
  if (options.quiet !== undefined) conditions.push({ kind: "quiet", intervalMs: parseSeconds("--quiet", options.quiet) * 1000 });
  if (conditions.length !== 1) throw usageFailure("pass exactly one of --text, --exit, --endpoint and --quiet");
  return conditions[0];
}

function describeExit(exited: WaitResult["exited"]): string {
  if (exited === undefined) return "the session ended and was removed";
  return `the session exited with code ${exited.code}${exited.signal ? ` (signal ${exited.signal})` : ""}`;
}

function describeMet(condition: WaitCondition, { cursor, exited, endpoints = [] }: WaitResult): string {
  switch (condition.kind) {
    case "text":
      return cursor === undefined ? "the text was printed, but the cursor behind it could not be read" : "the text was printed";
    case "exit":
      return describeExit(exited);
    case "endpoint":
      return `ready: ${endpoints.map((endpoint) => endpoint.url ?? `port ${endpoint.port}`).join(", ")}`;
    case "quiet":
      return `nothing was printed for ${condition.intervalMs / 1000} s`;
  }
}

function describeResult(condition: WaitCondition, result: WaitResult, timeoutSeconds: number): string {
  if (result.outcome === "met") return describeMet(condition, result);
  if (result.outcome === "timeout") return `the condition was not met within ${timeoutSeconds} s`;
  if (result.outcome === "output_lost") return "some output was dropped before it could be searched, and the text was not found in what was searched";
  return `${describeExit(result.exited)} before the condition was met`;
}

export class WaitCommand extends SessionOutputCommand<WaitCommandOptions> {
  readonly name = "wait <sessionId>";
  readonly description = "wait until a session prints a text, exits, serves an endpoint or stays quiet";
  protected readonly help = WAIT_HELP;
  readonly extraOptions: OptionSpec[] = [
    { flags: "--text <text>", description: "wait for this literal text in the printed output" },
    { flags: "--exit", description: "wait for the session to exit" },
    { flags: "--endpoint", description: "wait for the session to serve a network endpoint" },
    { flags: "--quiet <seconds>", description: "wait for this long without printed output" },
    { flags: "--after <cursor>", description: "start after a cursor from an earlier read or wait" },
    { flags: "--timeout <seconds>", description: `give up after this long (default: ${DEFAULT_TIMEOUT_SECONDS}, or ${DEFAULT_ENDPOINT_TIMEOUT_SECONDS} with --endpoint)` },
    JSON_OPTION,
  ];

  protected async perform(selector: string, options: WaitCommandOptions): Promise<void> {
    const condition = parseCondition(options);
    const defaultTimeout = condition.kind === "endpoint" ? DEFAULT_ENDPOINT_TIMEOUT_SECONDS : DEFAULT_TIMEOUT_SECONDS;
    const timeoutSeconds = parseSeconds("--timeout", options.timeout ?? String(defaultTimeout));
    const timeoutMs = timeoutSeconds * 1000;
    if (condition.kind === "quiet" && condition.intervalMs >= timeoutMs) {
      throw usageFailure("--quiet must be shorter than --timeout");
    }

    const deadline = performance.now() + timeoutMs;
    const signal = AbortSignal.timeout(Math.ceil(timeoutMs + FINISH_GRACE_MS));
    let opened;
    try {
      opened = await openSession(options, selector, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      this.report(condition, { outcome: "timeout", cursor: options.after }, timeoutSeconds, options.json);
      return;
    }
    const { client, sessionId } = opened;
    const result = await waitForSession(client, { sessionId, condition, after: options.after, deadline, signal });
    this.report(condition, result, timeoutSeconds, options.json, sessionId);
  }

  private report(condition: WaitCondition, result: WaitResult, timeoutSeconds: number, json: boolean | undefined, sessionId?: string): void {
    if (result.outcome === "removed") throw sessionRemoved();
    const message = describeResult(condition, result, timeoutSeconds);
    const outcome = result.outcome === "output_lost" ? "history_unavailable" : result.outcome;
    const reason = result.outcome === "output_lost" ? "expired_cursor" : undefined;
    const { cursor, exited, endpoints } = result;
    if (json) writeJson({ outcome, reason, condition: condition.kind, sessionId, cursor, exited, endpoints, message });
    else if (cursor !== undefined) process.stdout.write(`${plainLines(cursor)}\n`);
    writeNotice(message);
    process.exitCode = SESSION_OUTPUT_EXIT[outcome];
  }
}
