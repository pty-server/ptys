import type { SessionEndpoint, SessionEndpointSource } from "@pty-server/protocol";
import { endpointPort } from "../../endpoint-url.js";
import type { Session } from "../session.js";
import { OutputUrlScanner } from "./output-urls.js";
import type { HostListeners, ListenerScanner } from "./proc-listeners.js";

export const BOOT_SCAN_OFFSETS_MS = [1000, 2000, 4000, 8000, 16_000] as const;
export const OUTPUT_SCAN_DELAY_MS = 1000;
export const MIN_OUTPUT_SCAN_INTERVAL_MS = 2000;
export const IDLE_SCAN_INTERVAL_MS = 30_000;
export const MISSES_BEFORE_REMOVAL = 2;
export const URL_ONLY_GRACE_MS = 10_000;
export const MAX_ENDPOINTS_PER_SESSION = 32;

type UrlSource = Exclude<SessionEndpointSource, "socket">;

interface Entry {
  port: number;
  bind: string[];
  url?: string;
  urlSource?: UrlSource;
  firstSeen: number;
  owned: boolean;
  misses: number;
}

interface TrackedSession {
  readonly session: Session;
  readonly output: OutputUrlScanner;
  readonly entries: Map<number, Entry>;
  readonly release: () => void;
  published: string;
}

export interface SessionSource {
  onCreate(callback: (session: Session) => void): () => void;
}

export class EndpointTracker {
  private readonly tracked = new Map<string, TrackedSession>();
  private readonly releaseSource: () => void;
  private dueTimes: number[] = [];
  private timer?: NodeJS.Timeout;
  private scanning = false;
  private lastScanStartedAt = Number.NEGATIVE_INFINITY;
  private closed = false;
  private readonly scanner: ListenerScanner | undefined;

  constructor(sessions: SessionSource, scanner: ListenerScanner | undefined) {
    this.scanner = scanner;
    this.releaseSource = sessions.onCreate((session) => this.track(session));
  }

  report(sessionId: string, url: URL): boolean {
    const tracked = this.tracked.get(sessionId);
    if (tracked === undefined) return false;
    this.recordUrl(tracked, url, "reported");
    this.publish(tracked);
    return true;
  }

  close(): void {
    this.closed = true;
    this.releaseSource();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    for (const tracked of this.tracked.values()) tracked.release();
    this.tracked.clear();
  }

  private track(session: Session): void {
    const output = new OutputUrlScanner();
    const releaseData = session.onData((chunk) => this.handleOutput(session.id, chunk));
    const releaseExit = session.onExit(() => this.untrack(session.id));
    const tracked: TrackedSession = {
      session,
      output,
      entries: new Map(),
      release: () => {
        releaseData();
        releaseExit();
      },
      published: "[]",
    };
    this.tracked.set(session.id, tracked);
    const now = Date.now();
    for (const offset of BOOT_SCAN_OFFSETS_MS) this.scheduleAt(now + offset);
  }

  private untrack(sessionId: string): void {
    const tracked = this.tracked.get(sessionId);
    if (tracked === undefined) return;
    tracked.release();
    this.tracked.delete(sessionId);
    tracked.entries.clear();
    this.publish(tracked);
    if (this.tracked.size === 0) this.disarm();
  }

  private handleOutput(sessionId: string, chunk: string): void {
    const tracked = this.tracked.get(sessionId);
    if (tracked === undefined) return;
    const urls = tracked.output.feed(chunk);
    for (const url of urls) this.recordUrl(tracked, url, "output");
    if (urls.length > 0) this.publish(tracked);
    this.scheduleAfterOutput();
  }

  private recordUrl(tracked: TrackedSession, url: URL, source: UrlSource): void {
    const port = endpointPort(url);
    const existing = tracked.entries.get(port);
    if (existing === undefined) {
      if (tracked.entries.size >= MAX_ENDPOINTS_PER_SESSION) return;
      tracked.entries.set(port, { port, bind: [], url: url.href, urlSource: source, firstSeen: Date.now(), owned: false, misses: 0 });
      return;
    }
    if (existing.url !== undefined && source === "output") return;
    existing.url = url.href;
    existing.urlSource = source;
  }

  private applyScan(tracked: TrackedSession, host: HostListeners, now: number): void {
    const ownedPorts = host.owned.get(tracked.session.id) ?? new Map<number, readonly string[]>();
    for (const [port, bind] of ownedPorts) {
      const entry = tracked.entries.get(port);
      if (entry !== undefined) {
        entry.bind = [...bind];
        entry.owned = true;
        entry.misses = 0;
      } else if (tracked.entries.size < MAX_ENDPOINTS_PER_SESSION) {
        tracked.entries.set(port, { port, bind: [...bind], firstSeen: now, owned: true, misses: 0 });
      }
    }
    for (const entry of tracked.entries.values()) {
      if (ownedPorts.has(entry.port)) continue;
      const stillServed = !entry.owned && host.ports.has(entry.port);
      entry.misses = stillServed ? 0 : entry.misses + 1;
      const pastGrace = entry.owned || now - entry.firstSeen >= URL_ONLY_GRACE_MS;
      if (entry.misses >= MISSES_BEFORE_REMOVAL && pastGrace) tracked.entries.delete(entry.port);
    }
  }

  private publish(tracked: TrackedSession): void {
    const endpoints = [...tracked.entries.values()]
      .sort((left, right) => left.firstSeen - right.firstSeen || left.port - right.port)
      .map((entry): SessionEndpoint => ({
        port: entry.port,
        bind: entry.bind,
        ...(entry.url === undefined ? {} : { url: entry.url }),
        source: entry.urlSource ?? "socket",
        firstSeen: entry.firstSeen,
      }));
    const serialized = JSON.stringify(endpoints);
    if (serialized === tracked.published) return;
    tracked.published = serialized;
    tracked.session.setEndpoints(endpoints);
  }

  private scheduleAfterOutput(): void {
    if (this.scanner === undefined) return;
    const now = Date.now();
    const target = Math.max(now + OUTPUT_SCAN_DELAY_MS, this.lastScanStartedAt + MIN_OUTPUT_SCAN_INTERVAL_MS);
    if (this.dueTimes.some((due) => due >= now && due <= target)) return;
    this.scheduleAt(target);
  }

  private scheduleAt(time: number): void {
    if (this.scanner === undefined || this.closed) return;
    this.dueTimes = [...this.dueTimes, time].sort((left, right) => left - right);
    this.arm();
  }

  private arm(): void {
    if (this.scanning || this.closed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const next = this.dueTimes[0];
    if (next === undefined || this.tracked.size === 0) return;
    this.timer = setTimeout(() => void this.runScan(), Math.max(0, next - Date.now()));
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.dueTimes = [];
  }

  private async runScan(): Promise<void> {
    const scanner = this.scanner;
    if (scanner === undefined) return;
    this.timer = undefined;
    const startedAt = Date.now();
    this.lastScanStartedAt = startedAt;
    this.dueTimes = this.dueTimes.filter((due) => due > startedAt);
    this.scanning = true;
    try {
      const sessions = [...this.tracked.values()].map(({ session }) => ({ id: session.id, pid: session.pid }));
      const host = await scanner.scan(sessions);
      const now = Date.now();
      for (const tracked of this.tracked.values()) {
        this.applyScan(tracked, host, now);
        this.publish(tracked);
      }
    } catch {
      return;
    } finally {
      this.scanning = false;
      if (!this.closed && this.tracked.size > 0) {
        const idleScanAt = Date.now() + IDLE_SCAN_INTERVAL_MS;
        if (!this.dueTimes.some((due) => due <= idleScanAt)) this.dueTimes.push(idleScanAt);
        this.dueTimes.sort((left, right) => left - right);
        this.arm();
      }
    }
  }
}
