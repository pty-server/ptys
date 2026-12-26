import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { registerTypeScriptResolution } from "./helpers.mjs";

registerTypeScriptResolution();

const { PlainTextParser } = await import("../src/server/history/plain-text-parser.ts");
const { OutputLog } = await import("../src/server/history/output-log.ts");
const { CursorError, PrintedOutput } = await import("../src/server/history/printed-output.ts");
const { RenderedHistory } = await import("../src/server/history/rendered-history.ts");

const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/headless");
const { Unicode11Addon } = require("@xterm/addon-unicode11");

const CONTROL_CHARACTERS = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

const parse = (...chunks) => {
  const parser = new PlainTextParser(80);
  return chunks.map((chunk) => parser.parse(chunk)).join("");
};

function codeOf(action) {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof CursorError, String(error));
    return error.code;
  }
  assert.fail("expected a CursorError");
}

test("printed text drops escape sequences and control characters", () => {
  assert.equal(parse("\x1b[1;31mred\x1b[0m plain\r\n"), "red plain\n");
  assert.equal(parse("\x1b]0;window title\x07shown"), "shown");
  assert.equal(parse("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"), "link");
  assert.equal(parse("\x1bPq#0;2;0;0;0#0~~\x1b\\after"), "after");
  assert.equal(parse("\x1b_payload\x1b\\\x1b^payload\x1b\\\x1bXpayload\x1b\\after"), "after");
  assert.equal(parse("\x1b(B\x1b)0\x1b#8a\x1b=\x1b>b"), "ab");
  assert.equal(parse("a\x00\x07\x0e\x0f\x7fb"), "ab");
  assert.equal(parse("\x9b31mred\x9b0m\x9d0;title\x9cshown"), "redshown");
  assert.equal(parse("\x1b[31\x18shown"), "shown");
  assert.equal(parse("\x1b[3\r\n1mshown"), "\nshown");
});

test("printed text puts overwritten and repositioned output on its own line", () => {
  assert.equal(parse("10%\r20%\r\x1b[K30%\r\n"), "10%\n20%\n30%\n");
  assert.equal(parse("\x1b[2K\x1b[1Gone\x1b[2K\x1b[1Gtwo"), "one\ntwo");
  assert.equal(parse("\x1b[2J\x1b[Htop\x1b[5;1Hfifth"), "top\nfifth");
  assert.equal(parse("busy |\b/\b-"), "busy |\n/\n-");
  assert.equal(parse("a\r\r\nb\n\n\nc"), "a\nb\n\n\nc");
});

test("printed text keeps horizontal gaps as blanks without letting them grow unbounded", () => {
  assert.equal(parse("two\x1b[1Cwords\x1b[3Capart\ttab"), "two words   apart       tab");
  assert.equal(parse("ab\tc\r\n\td"), "ab      c\n        d");
  assert.equal(parse("abc\x1bE\td"), "abc\n        d");
  assert.equal(parse("a\x1b[20C\x1b[20D\x1b[1Cb"), "a b");
  assert.ok(parse("a\x1b[999999999Cb").length < 600);
  assert.ok(parse(`a${"\x1b[999C".repeat(1000)}b`).length < 600);
});

test("printed text resolves absolute columns against what the line already holds", () => {
  assert.equal(parse("\x1b[1G\x1b[0J> \x1b[3Gab"), "> ab");
  assert.equal(parse("hello world\x1b[5GXY"), "hello world\nXY");
  assert.equal(parse("ab\x1b[6Gc\x1b[10`d"), "ab   c   d");
  assert.equal(parse("\x1b[3;5Hab\x1b[7Gc"), "abc");
});

test("printed text follows the terminal width when a line wraps or is aligned to its edge", () => {
  assert.equal(parse(`${"x".repeat(90)}\x1b[60G[ OK ]`), `${"x".repeat(90)}${" ".repeat(49)}[ OK ]`);
  assert.equal(parse("start\x1b[999C\x1b[5D[ OK ]"), `start${" ".repeat(69)}[ OK ]`);
  const parser = new PlainTextParser(80);
  parser.resize(20);
  assert.equal(parser.parse("ab\x1b[999Cc"), `ab${" ".repeat(17)}c`);
});

test("printed text repeats a character the way the terminal does", () => {
  assert.equal(parse("-\x1b[9b|"), "----------|");
  assert.equal(parse("a\u{1F600}\x1b[2b"), "a\u{1F600}\u{1F600}\u{1F600}");
  assert.equal(parse("a\r\n\x1b[3bb"), "a\nb");
  assert.equal(parse("a\x1b[2b\x1b[2b\x1b(B\x1b[2b"), "aaa");
  assert.ok(parse("-\x1b[999999999b").length < 600);
});

test("printed text separates what is drawn at unrelated positions", () => {
  assert.equal(parse("status\x1b[1;20rnew"), "status\nnew");
  assert.equal(parse("abc\x1b[Ldef\x1b[Mghi\x1b[Zj"), "abc\ndef\nghi\nj");
  assert.equal(parse("$ vim\x1b[?1049heditor\x1b[?25l!\x1b[?1049lshell"), "$ vim\neditor!\nshell");
  assert.equal(parse("shell\x1b[?1;25;1049heditor"), "shell\neditor");
  assert.equal(parse("\x1b[?1048h\x1b[5;1Hstatus\x1b[?1048ltext"), "status\ntext");
  assert.equal(parse("status\x1b[?6hnew\x1b#8er"), "status\nnew\ner");
});

test("printed text shows line drawing characters as they are displayed", () => {
  assert.equal(parse("\x1b(0lqqk\x1b(Bq"), "\u250c\u2500\u2500\u2510q");
  assert.equal(parse("\x1b)0q\x0eq\x0fq"), "q\u2500q");
  assert.equal(parse("\x1b(0q\x1bcq"), "\u2500\nq");
  assert.equal(parse("\x1b(0q\x1b[!pq"), "\u2500q");
  assert.equal(parse("\x1b7\x1b(0q\x1b8q"), "\u2500\nq");
  assert.equal(parse("\x1b(0\x1b7\x1b[!p\x1b8q"), "q");
  assert.equal(parse("\x1b(0q\x1b%Gq"), "\u2500q");
  assert.equal(parse("\x1b[s\x1b(0q\x1b[uq"), "\u2500\nq");
  assert.equal(parse("\x1b[?1049h\x1b(0q\x1b[?1049lq"), "\u2500\nq");
  assert.equal(parse("\x1b[?1049h\x1b(0q\x1b7\x1b(B\x1b[?1049lq"), "\u2500\nq");
});

test("printed text does not depend on where the chunks were split", () => {
  const output = "\x1b(0q\x1b(B-\x1b[3b\x1b[20Gx\x1b[4;9Hy\x1b[?1049h\x1b[1mREADY\x1b[0m\r\n\x1b]0;t\x1b\\50%\r100%\x1b[2C\u{1F600}e\u0301\r\n\x9b1mend";
  const whole = parse(output);
  for (let split = 0; split <= output.length; split += 1) {
    if (/[\ud800-\udbff]$/.test(output.slice(0, split))) continue;
    assert.equal(parse(output.slice(0, split), output.slice(split)), whole, `split at ${split}`);
  }
  assert.equal(parse(...output.match(/[\s\S]/gu)), whole);
});

test("arbitrary bytes never put a control character into printed or rendered text", async () => {
  let seed = 7;
  const next = (limit) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % limit;
  };
  const pieces = ["\x1b[", "\x1b]", "\x1bP", "\x1b\\", "\x1b", "\x07", "\r", "\n", "\x9b", "\x9d", "\x90", "\x9c", "?", ";", "7", "m", "H", "C", "中", "\u{1F600}", "text"];
  const output = Array.from({ length: 20_000 }, () => next(4) === 0 ? String.fromCharCode(next(256)) : pieces[next(pieces.length)]).join("");
  assert.doesNotMatch(parse(output), CONTROL_CHARACTERS);

  const terminal = createTerminal({ logLevel: "off" });
  const history = new RenderedHistory(terminal);
  await write(terminal, output);
  assert.doesNotMatch(history.newest({ lines: 1000, maxBytes: 1 << 20 }).lines.join("\n"), CONTROL_CHARACTERS);
});

test("the output log bounds memory and reports what it dropped", () => {
  const log = new OutputLog({ blockBytes: 16, maxBlocks: 3 });
  assert.deepEqual([log.start, log.end], [0, 0]);
  for (let index = 0; index < 100; index += 1) log.append(String(index % 10));
  assert.equal(log.end, 100);
  assert.ok(log.end - log.start <= 48);
  assert.ok(log.end - log.start > 32);
  assert.equal(log.read(log.start, 1000).text, "0123456789".repeat(10).slice(log.start));
  assert.deepEqual(log.read(log.end, 1000), { text: "", end: 100 });
  log.append("a".repeat(1000));
  assert.equal(log.end, 1100);
  assert.ok(log.end - log.start <= 48);
});

test("the output log splits neither storage nor responses inside a character", () => {
  const log = new OutputLog({ blockBytes: 16, maxBlocks: 100 });
  const text = "aé中\u{1F600}".repeat(50);
  log.append(text);
  for (let maxBytes = 4; maxBytes < 24; maxBytes += 1) {
    let position = log.start;
    let collected = "";
    while (position < log.end) {
      const slice = log.read(position, maxBytes);
      assert.ok(Buffer.byteLength(slice.text) <= maxBytes);
      assert.ok(slice.end > position);
      collected += slice.text;
      position = slice.end;
    }
    assert.equal(collected, text, `maxBytes ${maxBytes}`);
  }
});

test("cursors resume exactly where the previous read ended", () => {
  const output = new PrintedOutput("session-a", 80, { blockBytes: 1024, maxBlocks: 4 });
  output.append("before RE");
  const first = output.read(undefined, 1024);
  assert.equal(first.text, "before RE");
  output.append("\x1b[1mADY\x1b[0m");
  output.append(" after");
  const second = output.read(first.cursor, 1024);
  assert.equal(first.text + second.text, "before READY after");
  assert.deepEqual(output.read(second.cursor, 1024), { startCursor: second.cursor, text: "", cursor: second.cursor, truncated: false, oldestDropped: false });
});

test("cursors that cannot be honoured each fail with their own code", () => {
  const output = new PrintedOutput("session-a", 80, { blockBytes: 16, maxBlocks: 2 });
  const other = new PrintedOutput("session-b", 80, { blockBytes: 16, maxBlocks: 2 });
  output.append("é");
  const early = output.read(undefined, 16).cursor;
  assert.equal(codeOf(() => output.read(other.cursor, 16)), "foreign_cursor");
  for (const malformed of ["", "session-a", "session-a.", "session-a.-1", "session-a.1.5", "session-a.01", "session-a.1e3", "session-a.99999999999999999999", "session-a.3", "session-a.1"]) {
    assert.equal(codeOf(() => output.read(malformed, 16)), "invalid_cursor", malformed);
  }
  output.append("x".repeat(100));
  assert.equal(codeOf(() => output.read(early, 16)), "expired_cursor");
  assert.equal(output.read(undefined, 16).oldestDropped, true);
});

function createTerminal(options = {}) {
  const terminal = new Terminal({ cols: 10, rows: 4, scrollback: 20, allowProposedApi: true, ...options });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  return terminal;
}

const write = (terminal, data) => new Promise((resolve) => terminal.write(data, resolve));

async function render(data, options, limits = {}) {
  const terminal = createTerminal(options);
  const history = new RenderedHistory(terminal);
  await write(terminal, data);
  return history.newest({ lines: 100, maxBytes: 1 << 20, ...limits });
}

test("rendered history joins wrapped rows and keeps wide and combining characters whole", async () => {
  assert.deepEqual((await render("abcdefghijklmnopqrstuvwxyz\r\nnext")).lines, ["abcdefghijklmnopqrstuvwxyz", "next"]);
  assert.deepEqual((await render("abcdefghi中文字e\u0301\u{1F600}")).lines, ["abcdefghi中文字e\u0301\u{1F600}"]);
  assert.deepEqual((await render("abcdefghi jkl")).lines, ["abcdefghi jkl"]);
});

test("rendered history trims trailing blanks and the empty rows under the output, but not blank lines between output", async () => {
  assert.deepEqual((await render("a   \r\n\r\n  b\t\r\n\x1b[44m   \x1b[0m")).lines, ["a", "", "  b"]);
  assert.deepEqual((await render("")).lines, []);
});

test("rendered history reports the newest lines within the line limit", async () => {
  const output = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\r\n");
  assert.deepEqual(await render(output, {}, { lines: 2 }), { lines: ["line 8", "line 9"], truncated: true, oldestDropped: false });
  assert.deepEqual((await render(output, {}, { lines: 10 })).truncated, false);
});

test("rendered history stays within the byte limit and never splits a character", async () => {
  const limited = await render("aaaa\r\nbbbb\r\ncccc", {}, { maxBytes: 9 });
  assert.deepEqual(limited, { lines: ["bbbb", "cccc"], truncated: true, oldestDropped: false });
  for (let maxBytes = 1; maxBytes < 40; maxBytes += 1) {
    const { lines, truncated } = await render("中é\u{1F600}".repeat(6), {}, { maxBytes });
    const text = lines.join("");
    assert.ok(Buffer.byteLength(text) <= maxBytes);
    assert.ok("中é\u{1F600}".repeat(6).endsWith(text));
    assert.doesNotMatch(text, /\ufffd|^[\udc00-\udfff]/);
    assert.equal(truncated, true);
  }
});

test("rendered history follows rewriting, erasing and resizing", async () => {
  assert.deepEqual((await render("10%\r20%\r100%\r\ndone")).lines, ["100%", "done"]);
  assert.deepEqual((await render("secret\r\n\x1b[H\x1b[2Jfresh")).lines, ["fresh"]);

  const terminal = createTerminal();
  const history = new RenderedHistory(terminal);
  await write(terminal, "abcdefghijklmnopqrstuvwxyz\r\nnext\r\n");
  for (const cols of [7, 40, 10]) {
    history.resize(cols, 4);
    assert.deepEqual(history.newest({ lines: 100, maxBytes: 1 << 20 }).lines, ["abcdefghijklmnopqrstuvwxyz", "next"], `${cols} columns`);
  }
});

test("rendered history keeps repainted alternate screen rows apart", async () => {
  const repaint = "abcdefghijklmn\x1b[1;1Hfirst\x1b[K\x1b[2;1Hsecond\x1b[K";
  assert.deepEqual((await render(`\x1b[?1049h\x1b[H${repaint}`)).lines, ["first", "second"]);
  assert.deepEqual((await render("\x1b[?1049h\x1b[Habcdefghi中klm")).lines, ["abcdefghi中klm"]);
});

test("rendered history keeps a wrapped line whole when the window grows with the cursor on it", async () => {
  const terminal = createTerminal();
  const history = new RenderedHistory(terminal);
  await write(terminal, "abcdefghijklmnopqrstuvwxyz");
  for (const cols of [16, 30]) {
    history.resize(cols, 4);
    assert.deepEqual(history.newest({ lines: 100, maxBytes: 1 << 20 }).lines, ["abcdefghijklmnopqrstuvwxyz"]);
  }
});

test("rendered history keeps a blank that a resize moved to the edge", async () => {
  const terminal = createTerminal({ cols: 20 });
  const history = new RenderedHistory(terminal);
  await write(terminal, "two\x1b[1Cwords\r\n");
  history.resize(4, 4);
  assert.deepEqual(history.newest({ lines: 100, maxBytes: 1 << 20 }).lines, ["two words"]);
});

test("rendered history leaves out alternate screen columns beyond a narrowed window", async () => {
  const terminal = createTerminal({ cols: 20 });
  const history = new RenderedHistory(terminal);
  await write(terminal, "\x1b[?1049h\x1b[Hleft-half|right-half");
  history.resize(10, 4);
  await write(terminal, "\x1b[Hnew\x1b[K\r\nabcdefghijklmno");
  assert.deepEqual(history.newest({ lines: 100, maxBytes: 1 << 20 }).lines, ["new", "abcdefghijklmno"]);
});

test("rendered history says when the scrollback has overflowed", async () => {
  const lines = (count) => Array.from({ length: count }, (_, index) => `${index}`).join("\r\n");
  const exactlyFull = await render(lines(24));
  assert.deepEqual([exactlyFull.lines[0], exactlyFull.oldestDropped], ["0", false]);
  assert.equal((await render(lines(25))).oldestDropped, true);
  assert.equal((await render(`${lines(10)}\r\n\x1b[3J`)).oldestDropped, true);
  const overflowed = await render(lines(40));
  assert.equal(overflowed.oldestDropped, true);
  assert.equal(overflowed.truncated, false);
  assert.equal(overflowed.lines[0], "16");
  assert.equal((await render(lines(4), { scrollback: 0 })).oldestDropped, false);
  assert.equal((await render(lines(5), { scrollback: 0 })).oldestDropped, true);
  const empty = createTerminal({ scrollback: 0 });
  const emptyHistory = new RenderedHistory(empty);
  emptyHistory.resize(20, 3);
  assert.equal(emptyHistory.newest({ lines: 1, maxBytes: 100 }).oldestDropped, false);

  await write(empty, "hi\x1b[?1049h");
  emptyHistory.resize(30, 4);
  emptyHistory.resize(31, 5);
  await write(empty, "\x1b[?1049l");
  assert.deepEqual(emptyHistory.newest({ lines: 1, maxBytes: 100 }), { lines: ["hi"], truncated: false, oldestDropped: false });
  await write(empty, "\x1b[H\x1b[2J");
  emptyHistory.resize(30, 5);
  assert.equal(emptyHistory.newest({ lines: 1, maxBytes: 100 }).oldestDropped, false);
  assert.equal((await render(`hi\x1bc${lines(5)}`, { scrollback: 0 })).oldestDropped, true);
  assert.equal((await render(`${lines(5)}\x1b[H\x1b[2J\x1b[3J${lines(9)}`)).oldestDropped, true);
  assert.equal((await render(`${lines(5)}\x1bc${lines(3)}`)).oldestDropped, true);
  assert.equal((await render(`${lines(3)}\x1b[3J`)).oldestDropped, false);
  assert.equal((await render(`${lines(24)}\x1b[2;4r\x1b[4;1H\r\nZ`)).oldestDropped, false);
  assert.equal((await render(`${lines(24)}\x1b[?1049h\n\n\n\n\n`)).oldestDropped, false);

  const exact = createTerminal({ scrollback: 2 });
  const exactHistory = new RenderedHistory(exact);
  await write(exact, "FIRST\r\nL0\r\nL1\x1b[?1049h");
  exactHistory.resize(9, 2);
  exactHistory.resize(5, 3);
  await write(exact, "\x1b[?1049l");
  assert.deepEqual(exactHistory.newest({ lines: 10, maxBytes: 100 }), { lines: ["FIRST", "L0", "L1"], truncated: false, oldestDropped: false });

  const covered = createTerminal();
  const coveredHistory = new RenderedHistory(covered);
  await write(covered, `${"x".repeat(10 * 20)}\r\n\x1b[?1049h`);
  coveredHistory.resize(5, 4);
  assert.equal(coveredHistory.newest({ lines: 1, maxBytes: 100 }).oldestDropped, true);

  const terminal = createTerminal();
  const history = new RenderedHistory(terminal);
  await write(terminal, `${"x".repeat(10 * 20)}\r\n`);
  assert.equal(history.newest({ lines: 1, maxBytes: 100 }).oldestDropped, false);
  history.resize(5, 4);
  history.resize(80, 4);
  assert.equal(history.newest({ lines: 1, maxBytes: 100 }).oldestDropped, true);
});

test("rendered history shows the alternate screen while it is active and the normal buffer on request", async () => {
  const terminal = createTerminal();
  const history = new RenderedHistory(terminal);
  await write(terminal, "shell\r\n\x1b[?1049h\x1b[Heditor");
  const limits = { lines: 100, maxBytes: 1 << 20 };
  assert.equal(history.alternateScreen, true);
  assert.deepEqual(history.newest(limits).lines, ["editor"]);
  assert.deepEqual(history.newest({ ...limits, buffer: "normal" }).lines, ["shell"]);
  await write(terminal, "\x1b[?1049l");
  assert.equal(history.alternateScreen, false);
  assert.deepEqual(history.newest(limits).lines, ["shell"]);
});
