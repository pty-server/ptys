type ParserState = "text" | "escape" | "escape-intermediate" | "csi" | "osc" | "string";

const MAX_REPEAT = 512;
const MAX_PARAMETERS = 32;
const MAX_PARAMETER = 9999;
const TAB_WIDTH = 8;
const ALTERNATE_SCREEN_AND_CURSOR = 1049;
const ORIGIN_MODE = 6;
const SAVED_CURSOR_MODES: readonly number[] = [1048, ALTERNATE_SCREEN_AND_CURSOR];
const ALTERNATE_SCREEN_MODES: readonly number[] = [47, 1047, ALTERNATE_SCREEN_AND_CURSOR];
const LINE_DRAWING_FROM = 0x60;
const LINE_DRAWING = "\u25c6\u2592\u2409\u240c\u240d\u240a\u00b0\u00b1\u2424\u240b\u2518\u2510\u250c\u2514\u253c\u23ba\u23bb\u2500\u23bc\u23bd\u251c\u2524\u2534\u252c\u2502\u2264\u2265\u03c0\u2260\u00a3\u00b7";

const BELL = 0x07;
const BACKSPACE = 0x08;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const FORM_FEED = 0x0c;
const CARRIAGE_RETURN = 0x0d;
const SHIFT_OUT = 0x0e;
const SHIFT_IN = 0x0f;
const CANCEL = 0x18;
const SUBSTITUTE = 0x1a;
const ESCAPE = 0x1b;
const DELETE = 0x7f;
const C1_TO_ESCAPE_FINAL = 0x40;
const PRIVATE_MODE = 0x3f;
const SOFT_RESET = 0x21;
const CSI_FINAL = 0x5b;

type Screen = "normal" | "alternate";

interface SavedCursor {
  column: number;
  lineDrawing: [boolean, boolean];
  activeCharset: 0 | 1;
}

const INITIAL_CURSOR: SavedCursor = { column: 0, lineDrawing: [false, false], activeCharset: 0 };

const isC1 = (code: number): boolean => code >= 0x80 && code <= 0x9f;
const isIntermediate = (code: number): boolean => code >= 0x20 && code <= 0x2f;

function nextControl(chunk: string, from: number): number {
  for (let index = from; index < chunk.length; index++) {
    const code = chunk.charCodeAt(index);
    if (code < 0x20 || (code >= DELETE && code <= 0x9f)) return index;
  }
  return chunk.length;
}

function lastCharacter(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xdc00 && last <= 0xdfff ? text.slice(-2) : text.slice(-1);
}

function toLineDrawing(text: string): string {
  return text.replace(/[`-~]/g, (character) => LINE_DRAWING[character.charCodeAt(0) - LINE_DRAWING_FROM]);
}

export class PlainTextParser {
  private state: ParserState = "text";
  private marker = 0;
  private readonly parameters = new Uint16Array(MAX_PARAMETERS);
  private parameterCount = 1;
  private lineDrawing: [boolean, boolean] = [false, false];
  private activeCharset: 0 | 1 = 0;
  private screen: Screen = "normal";
  private saved: Partial<Record<Screen, SavedCursor>> = {};
  private lastPrinted = "";
  private columns: number;
  private column = 0;
  private lineStarted = false;
  private moved = false;
  private gap = 0;

  constructor(columns: number) {
    this.columns = columns;
  }

  resize(columns: number): void {
    this.columns = columns;
  }

  parse(chunk: string): string {
    let printed = "";
    let index = 0;
    while (index < chunk.length) {
      if (this.state === "text" || this.state === "osc" || this.state === "string") {
        const end = nextControl(chunk, index);
        if (this.state === "text" && end > index) printed += this.print(chunk.slice(index, end));
        index = end;
      } else if (this.state === "csi") {
        index = this.consumeParameters(chunk, index);
      }
      if (index === chunk.length) break;
      printed += this.consume(chunk.charCodeAt(index));
      index++;
    }
    return printed;
  }

  private consume(code: number): string {
    if (code === ESCAPE) {
      this.state = "escape";
      return "";
    }
    if (code === CANCEL || code === SUBSTITUTE) {
      this.state = "text";
      this.lastPrinted = "";
      return "";
    }
    if (isC1(code)) return this.dispatchEscape(code - C1_TO_ESCAPE_FINAL);
    if (code === DELETE) return "";
    if (code < 0x20) {
      this.lastPrinted = "";
      if (this.state === "osc" && code === BELL) this.state = "text";
      return this.state === "osc" || this.state === "string" ? "" : this.execute(code);
    }
    if (this.state === "csi") return this.consumeCsi(code);
    if (isIntermediate(code)) {
      this.state = "escape-intermediate";
      this.marker = code;
      return "";
    }
    if (this.state === "escape") return this.dispatchEscape(code);
    this.state = "text";
    this.lastPrinted = "";
    this.dispatchIntermediate(String.fromCharCode(this.marker), String.fromCharCode(code));
    return "";
  }

  private execute(code: number): string {
    if (code >= LINE_FEED && code <= FORM_FEED) return this.lineFeed();
    if (code === CARRIAGE_RETURN) this.moveAway(0);
    else if (code === TAB) this.moveRight(TAB_WIDTH - (this.column % TAB_WIDTH));
    else if (code === BACKSPACE) this.moveTo(this.column - 1);
    else if (code === SHIFT_OUT) this.activeCharset = 1;
    else if (code === SHIFT_IN) this.activeCharset = 0;
    return "";
  }

  private dispatchEscape(final: number): string {
    this.state = "text";
    if (final !== CSI_FINAL) this.lastPrinted = "";
    switch (String.fromCharCode(final)) {
      case "[":
        this.state = "csi";
        this.marker = 0;
        this.parameterCount = 1;
        this.parameters[0] = 0;
        this.parameters[1] = 0;
        return "";
      case "]":
        this.state = "osc";
        return "";
      case "P":
      case "X":
      case "^":
      case "_":
        this.state = "string";
        return "";
      case "D":
        return this.lineFeed();
      case "E":
        this.column = 0;
        return this.lineFeed();
      case "c":
        this.resetCharsets();
        this.moveAway(0);
        this.screen = "normal";
        this.saved = {};
        return "";
      case "7":
        this.saveCursor();
        return "";
      case "8":
        this.restoreCursor();
        return "";
      case "M":
        this.moveAway();
        return "";
      default:
        return "";
    }
  }

  private consumeParameters(chunk: string, from: number): number {
    for (let index = from; index < chunk.length; index++) {
      const code = chunk.charCodeAt(index);
      if (code >= 0x30 && code <= 0x39) {
        const last = this.parameterCount - 1;
        if (last < MAX_PARAMETERS) this.parameters[last] = Math.min(this.parameters[last] * 10 + code - 0x30, MAX_PARAMETER);
      } else if (code === 0x3a || code === 0x3b) {
        if (this.parameterCount < MAX_PARAMETERS) this.parameters[this.parameterCount] = 0;
        this.parameterCount++;
      } else {
        return index;
      }
    }
    return chunk.length;
  }

  private consumeCsi(code: number): string {
    if (code < 0x40) {
      this.marker = code;
      return "";
    }
    this.state = "text";
    const final = String.fromCharCode(code);
    const repeated = this.lastPrinted;
    this.lastPrinted = "";
    if (final === "b" && this.marker === 0 && repeated !== "") {
      const run = this.print(lastCharacter(repeated).repeat(Math.min(this.count, MAX_REPEAT)));
      this.lastPrinted = "";
      return run;
    }
    if (this.marker === 0) this.dispatchCsi(final);
    else if (this.marker === PRIVATE_MODE && (final === "h" || final === "l")) {
      for (const mode of this.parameters.subarray(0, this.parameterCount)) this.setPrivateMode(mode, final === "h");
    } else if (this.marker === SOFT_RESET && final === "p") {
      this.resetCharsets();
      delete this.saved[this.screen];
    }
    return "";
  }

  private get count(): number {
    return Math.max(1, this.parameters[0]);
  }

  private setPrivateMode(mode: number, enabled: boolean): void {
    if (enabled && SAVED_CURSOR_MODES.includes(mode)) this.saveCursor();
    if (ALTERNATE_SCREEN_MODES.includes(mode)) {
      this.screen = enabled ? "alternate" : "normal";
      this.moveAway();
    }
    if (!enabled && SAVED_CURSOR_MODES.includes(mode)) this.restoreCursor();
    if (mode === ORIGIN_MODE) this.moveAway(0);
  }

  private saveCursor(): void {
    this.saved[this.screen] = { column: this.column, lineDrawing: [...this.lineDrawing], activeCharset: this.activeCharset };
  }

  private restoreCursor(): void {
    const { column, lineDrawing, activeCharset } = this.saved[this.screen] ?? INITIAL_CURSOR;
    this.lineDrawing = [...lineDrawing];
    this.activeCharset = activeCharset;
    this.moveAway(column);
  }

  private resetCharsets(): void {
    this.lineDrawing = [false, false];
    this.activeCharset = 0;
  }

  private dispatchCsi(final: string): void {
    switch (final) {
      case "C":
      case "a":
        this.moveRight(this.count);
        return;
      case "I":
        this.moveRight(TAB_WIDTH * this.count - (this.column % TAB_WIDTH));
        return;
      case "D":
        this.moveTo(this.column - this.count);
        return;
      case "G":
      case "`":
        this.moveTo(this.count - 1);
        return;
      case "H":
      case "f":
        this.moveAway(Math.max(1, this.parameters[1]) - 1);
        return;
      case "E":
      case "F":
      case "L":
      case "M":
      case "r":
        this.moveAway(0);
        return;
      case "A":
      case "B":
      case "Z":
      case "d":
      case "e":
        this.moveAway();
        return;
      case "s":
        this.saveCursor();
        return;
      case "u":
        this.restoreCursor();
        return;
    }
  }

  private dispatchIntermediate(intermediate: string, final: string): void {
    if (intermediate === "(") this.lineDrawing[0] = final === "0";
    else if (intermediate === ")") this.lineDrawing[1] = final === "0";
    else if (intermediate === "%") this.resetCharsets();
    else if (intermediate === "#" && final === "8") this.moveAway(0);
  }

  private print(text: string): string {
    const lineBreak = this.moved && this.lineStarted ? "\n" : "";
    const blanks = this.gap === 0 ? "" : " ".repeat(this.gap);
    this.moved = false;
    this.gap = 0;
    this.lineStarted = true;
    this.column = this.wrapped(this.column + text.length);
    this.lastPrinted = text;
    return lineBreak + blanks + (this.lineDrawing[this.activeCharset] ? toLineDrawing(text) : text);
  }

  private lineFeed(): string {
    this.moved = false;
    this.gap = 0;
    this.lineStarted = false;
    return "\n";
  }

  private moveAway(column = this.column): void {
    this.moved = true;
    this.gap = 0;
    this.column = column;
  }

  private wrapped(column: number): number {
    return column <= this.columns ? column : (column - 1) % this.columns + 1;
  }

  private moveRight(columns: number): void {
    const step = Math.max(-this.gap, Math.min(columns, this.columns - 1 - this.column));
    this.gap += step;
    this.column += step;
  }

  private moveTo(target: number): void {
    const column = Math.max(0, target);
    const distance = column - this.column;
    if (distance >= -this.gap) this.moveRight(distance);
    else this.moveAway(column);
  }
}
