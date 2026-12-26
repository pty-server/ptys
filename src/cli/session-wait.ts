import { setTimeout as sleep } from "node:timers/promises";
import type { Session, SessionEndpoint, SessionOutput } from "@pty-server/protocol";
import { HttpStatusError, type ApiClient } from "./api-client.js";
import { TextSearch, type OutputPosition } from "./text-search.js";

const SHORTEST_PAUSE_MS = 50;
const LONGEST_PAUSE_MS = 250;

export type WaitCondition =
  | { kind: "text"; text: string }
  | { kind: "exit" }
  | { kind: "endpoint" }
  | { kind: "quiet"; intervalMs: number };

export interface WaitResult {
  outcome: "met" | "timeout" | "exited" | "removed" | "output_lost";
  cursor?: string;
  exited?: Session["exited"];
  endpoints?: SessionEndpoint[];
}

type Progress = "backlog" | "changed" | "unchanged";

interface Watch {
  readonly whenRemoved: WaitResult["outcome"];
  check(): Promise<WaitResult | Progress>;
  timedOut(): Promise<WaitResult>;
}

export interface WaitRequest {
  sessionId: string;
  condition: WaitCondition;
  after?: string;
  deadline: number;
  signal: AbortSignal;
}

export async function waitForSession(client: ApiClient, { sessionId, condition, after, deadline, signal }: WaitRequest): Promise<WaitResult> {
  const watch = createWatch(client, sessionId, condition, after);
  let pause = SHORTEST_PAUSE_MS;
  try {
    if (after !== undefined) await client.readOutput(sessionId, { after, maxBytes: 0 });
    for (;;) {
      const checked = await watch.check();
      if (typeof checked === "object") return checked;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return watch.timedOut();
      if (checked === "backlog") continue;
      pause = checked === "changed" ? SHORTEST_PAUSE_MS : Math.min(pause * 2, LONGEST_PAUSE_MS);
      await sleep(Math.min(pause, remaining));
    }
  } catch (error) {
    if (signal.aborted) {
      const result = await watch.timedOut();
      return result.outcome === "timeout" ? { ...result, cursor: result.cursor ?? after } : result;
    }
    if (isSessionRemoved(error)) return { outcome: watch.whenRemoved };
    throw error;
  }
}

function isSessionRemoved(error: unknown): boolean {
  return error instanceof HttpStatusError && error.status === 404
    && (error.code === "session_not_found" || error.detail === "session not found");
}

function readyEndpoints(session: Session): SessionEndpoint[] {
  return (session.endpoints ?? []).filter((endpoint) => endpoint.bind.length > 0 || endpoint.source === "reported");
}

function createWatch(client: ApiClient, sessionId: string, condition: WaitCondition, after: string | undefined): Watch {
  switch (condition.kind) {
    case "text":
      return new TextWatch(client, sessionId, condition.text, after);
    case "exit":
      return new ExitWatch(client, sessionId);
    case "endpoint":
      return new EndpointWatch(client, sessionId);
    case "quiet":
      return new QuietWatch(client, sessionId, condition.intervalMs);
  }
}

class TextWatch implements Watch {
  readonly whenRemoved = "removed";
  private search: TextSearch;
  private outputLost = false;

  constructor(
    private readonly client: ApiClient,
    private readonly sessionId: string,
    private readonly text: string,
    private next: string | undefined,
  ) {
    this.search = new TextSearch(text);
  }

  async check(): Promise<WaitResult | Progress> {
    const page = await this.readNext();
    this.next = page.cursor;
    const end = this.search.findEnd(page.startCursor, page.text);
    if (end !== undefined) return { outcome: "met", cursor: await this.locate(end) };
    if (page.truncated) return "backlog";
    if (page.exited !== undefined) return this.unmet({ outcome: "exited", cursor: page.cursor, exited: page.exited });
    return page.text === "" ? "unchanged" : "changed";
  }

  async timedOut(): Promise<WaitResult> {
    const partial = this.search.startOfPartialMatch;
    const cursor = partial === undefined ? this.next : await this.locate(partial) ?? partial.after;
    return this.unmet({ outcome: "timeout", cursor });
  }

  private async readNext(): Promise<SessionOutput> {
    try {
      return await this.client.readOutput(this.sessionId, { after: this.next });
    } catch (error) {
      if (!(error instanceof HttpStatusError) || error.code !== "expired_cursor") throw error;
      this.outputLost = true;
      this.next = undefined;
      this.search = new TextSearch(this.text);
      return this.client.readOutput(this.sessionId);
    }
  }

  private unmet(result: WaitResult): WaitResult {
    return this.outputLost ? { ...result, outcome: "output_lost" } : result;
  }

  private async locate({ after, bytes }: OutputPosition): Promise<string | undefined> {
    if (bytes === 0) return after;
    try {
      return (await this.client.readOutput(this.sessionId, { after, maxBytes: bytes })).cursor;
    } catch {
      return undefined;
    }
  }
}

class ExitWatch implements Watch {
  readonly whenRemoved = "met";
  private latest: string | undefined;

  constructor(private readonly client: ApiClient, private readonly sessionId: string) {}

  async check(): Promise<WaitResult | Progress> {
    const { cursor, exited } = await this.client.readHistory(this.sessionId, { lines: 1 });
    this.latest = cursor;
    return exited === undefined ? "unchanged" : { outcome: "met", cursor, exited };
  }

  async timedOut(): Promise<WaitResult> {
    return { outcome: "timeout", cursor: this.latest };
  }
}

class EndpointWatch implements Watch {
  readonly whenRemoved = "exited";

  constructor(private readonly client: ApiClient, private readonly sessionId: string) {}

  async check(): Promise<WaitResult | Progress> {
    const session = await this.client.getSession(this.sessionId);
    const endpoints = readyEndpoints(session);
    if (endpoints.length > 0) return { outcome: "met", cursor: await this.endOfOutput(), endpoints };
    if (session.exited !== undefined) return { outcome: "exited", cursor: await this.endOfOutput(), exited: session.exited };
    return "unchanged";
  }

  async timedOut(): Promise<WaitResult> {
    return { outcome: "timeout", cursor: await this.endOfOutput() };
  }

  private async endOfOutput(): Promise<string | undefined> {
    try {
      return (await this.client.readHistory(this.sessionId, { lines: 1 })).cursor;
    } catch {
      return undefined;
    }
  }
}

class QuietWatch implements Watch {
  readonly whenRemoved = "exited";
  private latest: string | undefined;
  private quietSince = 0;

  constructor(
    private readonly client: ApiClient,
    private readonly sessionId: string,
    private readonly intervalMs: number,
  ) {}

  async check(): Promise<WaitResult | Progress> {
    const askedAt = performance.now();
    const { cursor, exited } = await this.client.readHistory(this.sessionId, { lines: 1 });
    if (exited !== undefined) return { outcome: "exited", cursor, exited };
    if (cursor !== this.latest) {
      this.latest = cursor;
      this.quietSince = performance.now();
      return "changed";
    }
    return askedAt - this.quietSince >= this.intervalMs ? { outcome: "met", cursor } : "unchanged";
  }

  async timedOut(): Promise<WaitResult> {
    return { outcome: "timeout", cursor: this.latest };
  }
}
