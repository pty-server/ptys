import type { SessionReadErrorCode } from "@pty-server/protocol";
import { OutputLog, type OutputLogLimits } from "./output-log.js";
import { PlainTextParser } from "./plain-text-parser.js";

type CursorErrorCode = Extract<SessionReadErrorCode, "invalid_cursor" | "foreign_cursor" | "expired_cursor">;

const CURSOR = /^([^.]+)\.(0|[1-9]\d*)$/;

const CURSOR_ERROR_MESSAGES: Record<CursorErrorCode, string> = {
  invalid_cursor: "cursor is malformed",
  foreign_cursor: "cursor belongs to another session",
  expired_cursor: "output after the cursor is no longer retained",
};

export class CursorError extends Error {
  readonly code: CursorErrorCode;

  constructor(code: CursorErrorCode) {
    super(CURSOR_ERROR_MESSAGES[code]);
    this.code = code;
  }
}

export interface PrintedText {
  startCursor: string;
  text: string;
  cursor: string;
  truncated: boolean;
  oldestDropped: boolean;
}

export class PrintedOutput {
  private readonly sessionId: string;
  private readonly parser: PlainTextParser;
  private readonly log: OutputLog;

  constructor(sessionId: string, columns: number, limits: OutputLogLimits) {
    this.sessionId = sessionId;
    this.parser = new PlainTextParser(columns);
    this.log = new OutputLog(limits);
  }

  append(chunk: string): void {
    this.log.append(this.parser.parse(chunk));
  }

  resize(columns: number): void {
    this.parser.resize(columns);
  }

  get cursor(): string {
    return this.cursorAt(this.log.end);
  }

  read(after: string | undefined, maxBytes: number): PrintedText {
    const start = after === undefined ? this.log.start : this.resolve(after);
    const { text, end } = this.log.read(start, maxBytes);
    return {
      startCursor: this.cursorAt(start),
      text,
      cursor: this.cursorAt(end),
      truncated: end < this.log.end,
      oldestDropped: this.log.start > 0,
    };
  }

  private cursorAt(offset: number): string {
    return `${this.sessionId}.${offset}`;
  }

  private resolve(cursor: string): number {
    const match = CURSOR.exec(cursor);
    if (match === null) throw new CursorError("invalid_cursor");
    if (match[1] !== this.sessionId) throw new CursorError("foreign_cursor");
    const offset = Number(match[2]);
    if (offset < this.log.start) throw new CursorError("expired_cursor");
    if (!this.log.isCharacterBoundary(offset)) throw new CursorError("invalid_cursor");
    return offset;
  }
}
