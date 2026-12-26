import { SESSION_HISTORY_LIMITS, SESSION_OUTPUT_LIMITS, type SessionHistory, type SessionHistoryBuffer, type SessionOutput } from "@pty-server/protocol";
import type { ApiClient } from "../api-client.js";
import { JSON_OPTION, type OptionSpec } from "../command.js";
import {
  ACCESS_EXIT_CODES_HELP,
  openSession,
  reportFailure,
  SESSION_OUTPUT_EXIT,
  SessionOutputCommand,
  UNAVAILABLE_EXIT_CODES_HELP,
  usageFailure,
  writeJson,
  writeNotice,
  type SessionOutputOptions,
} from "../session-output-command.js";
import { plainLines } from "../terminal-text.js";

const READ_HELP = `
Without --after, prints the newest lines of the scrollback and screen as they are displayed now. While a
full-screen program such as vim or tmux is active, only its screen is read; --buffer normal reads the history
behind it. Lines that left the scrollback cannot be read.

With --after, prints what the session printed after that cursor: the stream, not the display, so a progress
bar repeats and a full-screen program appears as fragments. The server retains about the last 1 MiB per
session, and one read returns about that much at most. When reading fails part of the way, the text read so far
is still printed and the exit code tells why it stopped.

Only plain text goes to stdout. The cursor to continue from goes to stderr as "ptys: cursor <cursor>", next
to a notice for each limit that applied. --json prints one object with the text, the cursor and the limits.

Examples:
  ptys read web --lines 50
  ptys read web --after "$cursor" > new-output.txt

Exit codes:
  ${SESSION_OUTPUT_EXIT.met}  the text was read, even when it is empty${ACCESS_EXIT_CODES_HELP}${UNAVAILABLE_EXIT_CODES_HELP}`;

const HISTORY_BUFFERS: readonly string[] = ["active", "normal"] satisfies SessionHistoryBuffer[];

export interface ReadCommandOptions extends SessionOutputOptions {
  lines?: string;
  buffer?: string;
  after?: string;
}

function parseLines(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value) || Number(value) > SESSION_HISTORY_LIMITS.maxLines) {
    throw usageFailure(`--lines must be an integer from 1 to ${SESSION_HISTORY_LIMITS.maxLines}`);
  }
  return Number(value);
}

function parseBuffer(value: string | undefined): SessionHistoryBuffer | undefined {
  if (value !== undefined && !HISTORY_BUFFERS.includes(value)) throw usageFailure("--buffer must be active or normal");
  return value as SessionHistoryBuffer | undefined;
}

interface RetainedOutput {
  output: SessionOutput;
  failure?: unknown;
}

async function readRetainedOutput(client: ApiClient, sessionId: string, after: string): Promise<RetainedOutput> {
  let output = await client.readOutput(sessionId, { after });
  while (output.truncated && Buffer.byteLength(output.text) < SESSION_OUTPUT_LIMITS.retainedBytes) {
    try {
      const next = await client.readOutput(sessionId, { after: output.cursor });
      output = { ...next, startCursor: output.startCursor, text: output.text + next.text };
    } catch (failure) {
      return { output, failure };
    }
  }
  return { output };
}

function historyNotices(history: SessionHistory, buffer: SessionHistoryBuffer | undefined): string[] {
  const notices: string[] = [];
  if (history.alternateScreen && buffer !== "normal") {
    notices.push("a full-screen program is active, so only its screen was read; --buffer normal reads the history behind it");
  }
  if (history.truncated) {
    notices.push(`older lines were left out; --lines reads up to ${SESSION_HISTORY_LIMITS.maxLines} lines, within 1 MiB`);
  } else if (history.oldestDropped) {
    notices.push("the session's oldest lines are no longer retained");
  }
  return notices;
}

function outputNotices(output: SessionOutput): string[] {
  const notices: string[] = [];
  if (output.alternateScreen) notices.push("a full-screen program is active; its repaints appear as fragments");
  if (output.truncated) notices.push("more output is retained; read again after the cursor");
  return notices;
}

function printText(text: string, notices: string[], cursor: string): void {
  const plain = plainLines(text);
  const promptNeedsNewLine = process.stdout.isTTY && plain !== "" && !plain.endsWith("\n");
  process.stdout.write(promptNeedsNewLine ? `${plain}\n` : plain);
  for (const notice of notices) writeNotice(notice);
  writeNotice(`cursor ${cursor}`);
}

export class ReadCommand extends SessionOutputCommand<ReadCommandOptions> {
  readonly name = "read <sessionId>";
  readonly description = "print a session's output as plain text without attaching";
  protected readonly help = READ_HELP;
  readonly extraOptions: OptionSpec[] = [
    { flags: "--lines <count>", description: `most lines of history to print, up to ${SESSION_HISTORY_LIMITS.maxLines} (default: ${SESSION_HISTORY_LIMITS.defaultLines})` },
    { flags: "--buffer <buffer>", description: "active: what is displayed (default); normal: the history behind a full-screen program" },
    { flags: "--after <cursor>", description: "print what the session printed after a cursor from an earlier read or wait" },
    JSON_OPTION,
  ];

  protected async perform(selector: string, options: ReadCommandOptions): Promise<void> {
    const { after, json } = options;
    const lines = parseLines(options.lines);
    const buffer = parseBuffer(options.buffer);
    if (after !== undefined && (lines !== undefined || buffer !== undefined)) {
      throw usageFailure("--after reads printed output, so it cannot be combined with --lines or --buffer");
    }

    const { client, sessionId } = await openSession(options, selector);
    if (after !== undefined) {
      const { output, failure } = await readRetainedOutput(client, sessionId, after);
      if (!json) printText(output.text, failure === undefined ? outputNotices(output) : [], output.cursor);
      if (failure !== undefined) reportFailure(failure, json, output);
      else if (json) writeJson(output);
      return;
    }
    const history = await client.readHistory(sessionId, { lines, buffer });
    if (json) writeJson(history);
    else printText(history.lines.map((line) => `${line}\n`).join(""), historyNotices(history, buffer), history.cursor);
  }
}
