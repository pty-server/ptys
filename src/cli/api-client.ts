import type { CreateSessionRequest, CreateWorkspaceRequest, DirectoryListing, ExecSessionRequest, ExecSessionResponse, Listener, ListenersResponse, ServerInfo, Session, SessionHistory, SessionHistoryBuffer, SessionOutput, Workspace } from "@pty-server/protocol";
import { describeTarget, sendRequest } from "./http.js";
import type { ServerTarget } from "./target.js";

function parseErrorBody(body: string): { detail?: string; code?: string } {
  try {
    const { error, code } = JSON.parse(body) as { error?: unknown; code?: unknown };
    return {
      detail: typeof error === "string" ? error : undefined,
      code: typeof code === "string" ? code : undefined,
    };
  } catch {
    return {};
  }
}

function queryString(parameters: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== undefined) query.set(name, String(value));
  }
  return query.size === 0 ? "" : `?${query}`;
}

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly detail?: string,
    readonly code?: string,
  ) {
    super(`${status} ${statusText}${detail === undefined ? "" : `: ${detail}`}`);
    this.name = "HttpStatusError";
  }
}

export class UnauthorizedError extends Error {
  constructor() {
    super("unauthorized - set PTYS_TOKEN or --token");
    this.name = "UnauthorizedError";
  }
}

export class ApiClient {
  constructor(private readonly target: ServerTarget, private readonly signal?: AbortSignal) {}

  async getServerInfo(): Promise<ServerInfo> {
    return this.request<ServerInfo>("/v1/info");
  }

  async listOrigins(): Promise<string[]> {
    const response = await this.request<{ origins: string[] }>("/v1/config/origins");
    return response.origins;
  }

  async allowOrigin(origin: string): Promise<string[]> {
    const response = await this.request<{ origins: string[] }>("/v1/config/origins", { method: "POST", body: { origin } });
    return response.origins;
  }

  async removeOrigin(origin: string): Promise<string[]> {
    const response = await this.request<{ origins: string[] }>(`/v1/config/origins?origin=${encodeURIComponent(origin)}`, { method: "DELETE" });
    return response.origins;
  }

  async listListeners(): Promise<Listener[]> {
    const response = await this.request<ListenersResponse>("/v1/config/listeners");
    return response.listeners;
  }

  async addListener(address: Listener): Promise<ListenersResponse> {
    return this.request<ListenersResponse>("/v1/config/listeners", { method: "POST", body: address });
  }

  async removeListener(address: Listener): Promise<Listener[]> {
    const query = new URLSearchParams({ host: address.host, port: String(address.port) });
    const response = await this.request<ListenersResponse>(`/v1/config/listeners?${query}`, { method: "DELETE" });
    return response.listeners;
  }

  async createWorkspace(input: CreateWorkspaceRequest): Promise<Workspace> {
    return this.request<Workspace>("/v1/workspaces", {
      method: "POST",
      body: input,
    });
  }

  async listWorkspaces(): Promise<Workspace[]> {
    return this.request<Workspace[]>("/v1/workspaces");
  }

  async listDirectories(path?: string, q?: string, cursor?: string, workspaceId?: string): Promise<DirectoryListing> {
    const params = new URLSearchParams();
    if (workspaceId !== undefined) params.set("workspaceId", workspaceId);
    if (path !== undefined) params.set("path", path);
    if (q !== undefined) params.set("q", q);
    if (cursor !== undefined) params.set("cursor", cursor);
    return this.request<DirectoryListing>(`/v1/directories${params.size === 0 ? "" : `?${params}`}`);
  }

  async createSession(input: CreateSessionRequest): Promise<Session> {
    return this.request<Session>("/v1/sessions", {
      method: "POST",
      body: input,
    });
  }

  async listSessions(workspaceId?: string): Promise<Session[]> {
    const query = workspaceId
      ? `?workspaceId=${encodeURIComponent(workspaceId)}`
      : "";
    return this.request<Session[]>(`/v1/sessions${query}`);
  }

  async getSession(id: string): Promise<Session> {
    return this.request<Session>(`/v1/sessions/${encodeURIComponent(id)}`);
  }

  async readHistory(id: string, { lines, buffer }: { lines?: number; buffer?: SessionHistoryBuffer } = {}): Promise<SessionHistory> {
    return this.request<SessionHistory>(`/v1/sessions/${encodeURIComponent(id)}/history${queryString({ lines, buffer })}`);
  }

  async readOutput(id: string, { after, maxBytes }: { after?: string; maxBytes?: number } = {}): Promise<SessionOutput> {
    return this.request<SessionOutput>(`/v1/sessions/${encodeURIComponent(id)}/output${queryString({ after, maxBytes })}`);
  }

  async renameSession(id: string, name: string): Promise<Session> {
    return this.request<Session>(`/v1/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: { name },
    });
  }

  async killSession(id: string, signal?: string): Promise<void> {
    const query = signal ? `?signal=${encodeURIComponent(signal)}` : "";
    await this.request<void>(`/v1/sessions/${encodeURIComponent(id)}${query}`, {
      method: "DELETE",
    });
  }

  async signalSession(id: string, signal: string): Promise<void> {
    await this.request<void>(`/v1/sessions/${encodeURIComponent(id)}/signal`, {
      method: "POST",
      body: { signal },
    });
  }

  async execSession(id: string, input: ExecSessionRequest): Promise<ExecSessionResponse> {
    return this.request<ExecSessionResponse>(`/v1/sessions/${encodeURIComponent(id)}/exec`, {
      method: "POST",
      body: input,
    });
  }

  private async request<T>(
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (this.target.token !== undefined) {
      headers["authorization"] = `Bearer ${this.target.token}`;
    }

    let response;
    try {
      response = await sendRequest(this.target, path, {
        method: options.method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: this.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Request to ${describeTarget(this.target)}${path} failed: ${message}`);
    }

    if (response.status < 200 || response.status >= 300) {
      if (response.status === 401) {
        throw new UnauthorizedError();
      }
      const { detail, code } = parseErrorBody(response.body);
      throw new HttpStatusError(response.status, response.statusText, detail, code);
    }

    if (response.status === 204 || response.body.length === 0) {
      return undefined as T;
    }

    return JSON.parse(response.body) as T;
  }
}
