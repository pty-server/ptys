import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { spawn, type IPty } from "node-pty";
import type { Terminal as TerminalType } from "@xterm/headless";
import type { SerializeAddon as SerializeAddonType } from "@xterm/addon-serialize";
import {
  SESSION_OUTPUT_LIMITS,
  type SessionEndpoint,
  type SessionHistory,
  type SessionOutput,
  type Session as SessionWire,
} from "@pty-server/protocol";
import { verifyToken } from "./auth.js";
import { SESSION_ID_VARIABLE } from "./endpoints/proc-listeners.js";
import { PrintedOutput } from "./history/printed-output.js";
import { RenderedHistory, type RenderLimits } from "./history/rendered-history.js";
import { MouseEncodingModes } from "./mouse-encoding.js";

const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/headless") as { Terminal: typeof TerminalType };
const { SerializeAddon } = require("@xterm/addon-serialize") as {
  SerializeAddon: typeof SerializeAddonType;
};
const { Unicode11Addon } = require("@xterm/addon-unicode11") as {
  Unicode11Addon: new () => Parameters<TerminalType["loadAddon"]>[0];
};

const PRINTED_OUTPUT_BLOCK_BYTES = 64 * 1024;

export interface OutputRequest {
  after?: string;
  maxBytes: number;
}

export interface Session {
  readonly id: string;
  readonly workspaceId: string;
  readonly followSize: boolean;
  readonly everAttached: boolean;
  readonly environment: Record<string, string | undefined>;
  readonly pid: number;
  readonly cwd: string;
  readonly exited: SessionWire["exited"];
  readonly endpoints: readonly SessionEndpoint[];
  markAttached(): void;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  rename(name: string): void;
  move(workspaceId: string): void;
  verifyEventToken(token: string | undefined): boolean;
  setEndpoints(endpoints: SessionEndpoint[]): void;
  onTitleChange(callback: (title: string) => void): () => void;
  onEndpointsChange(callback: (endpoints: readonly SessionEndpoint[]) => void): () => void;
  onData(callback: (chunk: string, seq: number) => void): () => void;
  onExit(callback: (event: { code: number; signal?: number; at: number }) => void): () => void;
  readonly currentSeq: number;
  snapshot(): Promise<string>;
  readHistory(limits: RenderLimits): Promise<SessionHistory>;
  readOutput(request: OutputRequest): Promise<SessionOutput>;
  toJSON(): SessionWire;
}

export interface PtySessionOptions {
  id: string;
  workspaceId: string;
  cwd: string;
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  cols: number;
  rows: number;
  name?: string;
  followSize?: boolean;
  scrollback?: number;
  eventEndpoint?: string;
  eventToken?: string;
}

export class PtySession implements Session {
  readonly id: string;
  workspaceId: string;
  name: string;
  readonly cmd: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly followSize: boolean;
  cols: number;
  rows: number;
  readonly createdAt: number;
  readonly cwd: string;
  readonly environment: Record<string, string | undefined>;
  readonly pty: IPty;
  exited: SessionWire["exited"];
  everAttached = false;
  endpoints: readonly SessionEndpoint[] = [];
  private readonly eventToken?: string;

  private readonly term: TerminalType;
  private readonly serialize: SerializeAddonType;
  private readonly mouseEncoding: MouseEncodingModes;
  private readonly history: RenderedHistory;
  private readonly printed: PrintedOutput;
  private sequence = 0;
  private readonly dataCallbacks = new Set<(chunk: string, seq: number) => void>();
  private readonly exitCallbacks = new Set<(event: { code: number; signal?: number; at: number }) => void>();
  private readonly titleCallbacks = new Set<(title: string) => void>();
  private readonly endpointCallbacks = new Set<(endpoints: readonly SessionEndpoint[]) => void>();

  constructor(options: PtySessionOptions) {
    this.id = options.id;
    this.workspaceId = options.workspaceId;
    this.name = options.name ?? options.cmd;
    this.cmd = options.cmd;
    this.args = options.args ?? [];
    this.env = options.env ?? {};
    this.cols = options.cols;
    this.rows = options.rows;
    this.followSize = options.followSize ?? false;
    this.createdAt = Date.now();
    this.cwd = realpathSync(options.cwd);
    this.exited = undefined;
    this.eventToken = options.eventToken;
    const { PTYS_TOKEN: _token, PTYS_DAEMON: _daemon, ...parentEnvironment } = process.env;
    const eventEnvironment = options.eventEndpoint !== undefined && options.eventToken !== undefined
      ? { PTYS_EVENT_ENDPOINT: `${options.eventEndpoint}?token=${encodeURIComponent(options.eventToken)}` }
      : {};
    this.environment = { COLORTERM: "truecolor", TERM: "xterm-256color", ...parentEnvironment, ...this.env, [SESSION_ID_VARIABLE]: this.id, ...eventEnvironment };
    this.pty = spawn(this.cmd, this.args, {
      cwd: this.cwd,
      env: this.environment,
      cols: this.cols,
      rows: this.rows,
      name: "xterm-256color",
    });

    this.term = new Terminal({
      cols: this.cols,
      rows: this.rows,
      scrollback: options.scrollback ?? 5000,
      allowProposedApi: true,
    });
    this.serialize = new SerializeAddon();
    this.term.loadAddon(this.serialize);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    this.mouseEncoding = new MouseEncodingModes(this.term);
    this.history = new RenderedHistory(this.term);
    this.printed = new PrintedOutput(this.id, this.cols, {
      blockBytes: PRINTED_OUTPUT_BLOCK_BYTES,
      maxBlocks: SESSION_OUTPUT_LIMITS.retainedBytes / PRINTED_OUTPUT_BLOCK_BYTES,
    });
    this.term.onTitleChange((title) => {
      for (const callback of this.titleCallbacks) callback(title);
    });

    this.pty.onData((chunk) => {
      const seq = ++this.sequence;
      this.term.write(chunk);
      this.printed.append(chunk);
      for (const callback of this.dataCallbacks) {
        callback(chunk, seq);
      }
    });

    this.pty.onExit(({ exitCode, signal }) => {
      this.exited = { code: exitCode, signal, at: Date.now() };
      const event = this.exited;
      for (const callback of this.exitCallbacks) {
        callback(event);
      }
    });
  }

  write(data: string | Buffer): void {
    if (this.exited === undefined) {
      this.pty.write(data);
    }
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    if (this.exited === undefined) {
      this.pty.resize(cols, rows);
    }
    this.history.resize(cols, rows);
    this.printed.resize(cols);
  }

  kill(signal = "SIGTERM"): void {
    if (this.exited === undefined) {
      this.pty.kill(signal);
    }
  }

  rename(name: string): void {
    this.name = name;
  }

  move(workspaceId: string): void {
    this.workspaceId = workspaceId;
  }

  markAttached(): void {
    this.everAttached = true;
  }

  setEndpoints(endpoints: SessionEndpoint[]): void {
    this.endpoints = endpoints;
    for (const callback of this.endpointCallbacks) callback(endpoints);
  }

  verifyEventToken(token: string | undefined): boolean {
    return this.eventToken !== undefined && verifyToken(token, this.eventToken);
  }

  get currentSeq(): number {
    return this.sequence;
  }

  get unicodeVersion(): string {
    return this.term.unicode.activeVersion;
  }

  snapshot(): Promise<string> {
    return this.afterPendingOutput(() => {
      const body = this.serialize.serialize({ scrollback: 0 });
      const buf = this.term.buffer.active;
      const cup = `\x1b[${buf.cursorY + 1};${buf.cursorX + 1}H`;
      return this.mouseEncoding.serialize() + body + cup;
    });
  }

  async readHistory(limits: RenderLimits): Promise<SessionHistory> {
    const { cursor } = this.printed;
    const { exited } = this;
    return this.afterPendingOutput(() => ({
      sessionId: this.id,
      cursor,
      alternateScreen: this.history.alternateScreen,
      exited,
      ...this.history.newest(limits),
    }));
  }

  async readOutput({ after, maxBytes }: OutputRequest): Promise<SessionOutput> {
    const printed = this.printed.read(after, maxBytes);
    const { exited } = this;
    return this.afterPendingOutput(() => ({
      sessionId: this.id,
      alternateScreen: this.history.alternateScreen,
      exited,
      ...printed,
    }));
  }

  private afterPendingOutput<T>(read: () => T): Promise<T> {
    return new Promise((resolve) => {
      this.term.write("", () => resolve(read()));
    });
  }

  onData(callback: (chunk: string, seq: number) => void): () => void {
    this.dataCallbacks.add(callback);
    return () => this.dataCallbacks.delete(callback);
  }

  onExit(callback: (event: { code: number; signal?: number; at: number }) => void): () => void {
    this.exitCallbacks.add(callback);
    return () => this.exitCallbacks.delete(callback);
  }

  onTitleChange(callback: (title: string) => void): () => void {
    this.titleCallbacks.add(callback);
    return () => this.titleCallbacks.delete(callback);
  }

  onEndpointsChange(callback: (endpoints: readonly SessionEndpoint[]) => void): () => void {
    this.endpointCallbacks.add(callback);
    return () => this.endpointCallbacks.delete(callback);
  }

  get pid(): number {
    return this.pty.pid;
  }

  private get foregroundProcess(): string | undefined {
    if (this.exited !== undefined) return undefined;
    try {
      return this.pty.process;
    } catch {
      return undefined;
    }
  }

  toJSON(): SessionWire {
    return {
      id: this.id,
      workspaceId: this.workspaceId,
      name: this.name,
      cmd: this.cmd,
      args: this.args,
      env: this.env,
      cols: this.cols,
      rows: this.rows,
      followSize: this.followSize,
      createdAt: this.createdAt,
      pid: this.pid,
      cwd: this.cwd,
      process: this.foregroundProcess,
      exited: this.exited,
      endpoints: [...this.endpoints],
    };
  }
}
