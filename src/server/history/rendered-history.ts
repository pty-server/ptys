import type { IBuffer, IBufferLine, IMarker, Terminal } from "@xterm/headless";
import type { SessionHistoryBuffer } from "@pty-server/protocol";

const ERASE_SCROLLBACK = 3;
const ALTERNATE_SCREEN_MODES: readonly unknown[] = [47, 1047, 1049];

export interface RenderLimits {
  lines: number;
  maxBytes: number;
  buffer?: SessionHistoryBuffer;
}

export interface RenderedLines {
  lines: string[];
  truncated: boolean;
  oldestDropped: boolean;
}

export class RenderedHistory {
  private readonly terminal: Terminal;
  private oldestDropped = false;
  private trackedOldestLine: IMarker | undefined;

  constructor(terminal: Terminal) {
    this.terminal = terminal;
    this.trackOldestLine();
    terminal.buffer.onBufferChange(() => this.trackOldestLine());
    terminal.onScroll(() => {
      if (this.oldestDropped || this.alternateScreen) return;
      if (this.trackedOldestLine?.isDisposed) this.oldestDropped = true;
      this.trackedOldestLine ??= this.isFull ? this.markOldestLine() : undefined;
    });
    for (const id of [{ final: "J" }, { prefix: "?", final: "J" }]) {
      terminal.parser.registerCsiHandler(id, ([mode]) => {
        if (mode === ERASE_SCROLLBACK && !this.alternateScreen) this.noteScrollbackCleared();
        return false;
      });
    }
    terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (modes) => {
      if (!this.alternateScreen && modes.some((mode) => ALTERNATE_SCREEN_MODES.includes(mode))) {
        this.trackedOldestLine?.dispose();
        this.trackedOldestLine = this.markOldestLine();
      }
      return false;
    });
    terminal.parser.registerEscHandler({ final: "c" }, () => {
      this.noteScrollbackCleared();
      return false;
    });
  }

  get alternateScreen(): boolean {
    return this.terminal.buffer.active.type === "alternate";
  }

  resize(cols: number, rows: number): void {
    const oldestLine = this.alternateScreen ? this.trackedOldestLine : this.markOldestLine();
    this.terminal.resize(cols, rows);
    if (oldestLine?.isDisposed) this.oldestDropped = true;
    if (this.alternateScreen) return;
    oldestLine?.dispose();
    this.trackOldestLine();
  }

  newest(limits: RenderLimits): RenderedLines {
    const buffer = limits.buffer === "normal" ? this.terminal.buffer.normal : this.terminal.buffer.active;
    return { ...newestLines(buffer, this.terminal.cols, limits), oldestDropped: this.oldestDropped };
  }

  private get isFull(): boolean {
    return this.terminal.buffer.normal.length >= this.terminal.rows + (this.terminal.options.scrollback ?? 0);
  }

  private noteScrollbackCleared(): void {
    if (this.terminal.buffer.normal.length > this.terminal.rows) this.oldestDropped = true;
  }

  private trackOldestLine(): void {
    if (this.alternateScreen) return;
    this.trackedOldestLine?.dispose();
    this.trackedOldestLine = this.isFull && !this.oldestDropped ? this.markOldestLine() : undefined;
  }

  private markOldestLine(): IMarker | undefined {
    const { baseY, cursorY } = this.terminal.buffer.active;
    return this.terminal.registerMarker(-(baseY + cursorY));
  }
}

function newestLines(buffer: IBuffer, cols: number, limits: RenderLimits): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let fragments: string[] = [];
  let bytes = 0;
  let truncated = false;
  let line = buffer.getLine(buffer.length - 1);
  let continuation: IBufferLine | undefined;

  for (let row = buffer.length - 1; line !== undefined; row--) {
    if (lines.length === limits.lines) {
      truncated = true;
      break;
    }
    const text = rowText(line, cols, continuation);
    const size = Buffer.byteLength(text);
    if (bytes + size > limits.maxBytes) {
      truncated = true;
      if (lines.length > 0) fragments = [];
      else fragments.push(utf8Tail(text, limits.maxBytes - bytes));
      break;
    }
    bytes += size;
    fragments.push(text);

    const previous = row === 0 ? undefined : buffer.getLine(row - 1);
    if (previous !== undefined && isContinuation(buffer, cols, line, previous)) {
      continuation = line;
    } else {
      const joined = joinFragments(fragments);
      const belowOutput = lines.length === 0 && joined.length === 0 && row >= buffer.baseY;
      if (!belowOutput) lines.push(joined);
      fragments = [];
      continuation = undefined;
    }
    line = previous;
  }
  if (fragments.length > 0) lines.push(joinFragments(fragments));
  return { lines: lines.reverse(), truncated };
}

function isContinuation(buffer: IBuffer, cols: number, line: IBufferLine, previous: IBufferLine): boolean {
  if (!line.isWrapped) return false;
  const repaintedRowsStayMarkedWrapped = buffer.type === "alternate";
  return !repaintedRowsStayMarkedWrapped || !lastCellIsEmpty(previous, cols) || startsWithWideCharacter(line);
}

function lastCellIsEmpty(line: IBufferLine, cols: number): boolean {
  const cell = line.getCell(cols - 1);
  return cell?.getChars() === "" && cell.getWidth() === 1;
}

function startsWithWideCharacter(line: IBufferLine): boolean {
  return line.getCell(0)?.getWidth() === 2;
}

function joinFragments(newestFirst: string[]): string {
  return newestFirst.reverse().join("").trimEnd();
}

function rowText(line: IBufferLine, cols: number, continuation: IBufferLine | undefined): string {
  if (continuation === undefined) return line.translateToString(true, 0, cols);
  const unwritten = trailingUnwrittenCells(line, cols);
  const isBlank = unwritten === 1 && !startsWithWideCharacter(continuation);
  return line.translateToString(false, 0, isBlank ? cols : cols - unwritten);
}

function trailingUnwrittenCells(line: IBufferLine, cols: number): number {
  let count = 0;
  while (count < cols && lastCellIsEmpty(line, cols - count)) count++;
  return count;
}

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}
