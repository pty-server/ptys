import type { ServerResponse } from "node:http";
import {
  SESSION_HISTORY_LIMITS,
  SESSION_OUTPUT_LIMITS,
  SessionHistoryBufferSchema,
  type SessionHistoryBuffer,
  type SessionReadError,
  type SessionReadErrorCode,
} from "@pty-server/protocol";
import { Value } from "@sinclair/typebox/value";
import { extractBearerToken } from "../auth.js";
import { CursorError } from "../history/printed-output.js";
import type { Session } from "../session.js";
import type { SessionManager } from "../session-manager.js";
import { registerRoute, sendJson, type HttpRouter, type RequestContext } from "./utils.js";

const STATUS_BY_CODE: Record<SessionReadErrorCode, number> = {
  invalid_request: 400,
  invalid_cursor: 400,
  access_denied: 403,
  session_not_found: 404,
  foreign_cursor: 409,
  expired_cursor: 410,
};

type HistoryQuery = { lines: number; buffer: SessionHistoryBuffer };

export function registerHistoryRoutes(router: HttpRouter, { sessionManager }: { sessionManager: SessionManager }): void {
  registerRoute(router, "GET", "/v1/sessions/:id/history", async (context, { id }) => {
    const session = readableSession(sessionManager, context, id);
    if (session === undefined) return;
    const query = parseHistoryQuery(context.url.searchParams);
    if (query === undefined) {
      sendReadError(context.response, "invalid_request", `lines must be an integer from 1 to ${SESSION_HISTORY_LIMITS.maxLines} and buffer active or normal`);
      return;
    }
    sendJson(context.response, 200, await session.readHistory({ ...query, maxBytes: SESSION_HISTORY_LIMITS.maxBytes }));
  });

  registerRoute(router, "GET", "/v1/sessions/:id/output", async (context, { id }) => {
    const session = readableSession(sessionManager, context, id);
    if (session === undefined) return;
    const maxBytes = parseMaxBytes(context.url.searchParams);
    if (maxBytes === undefined) {
      sendReadError(context.response, "invalid_request", `maxBytes must be an integer from 0 to ${SESSION_OUTPUT_LIMITS.maxBytes}`);
      return;
    }
    try {
      const after = context.url.searchParams.get("after") ?? undefined;
      sendJson(context.response, 200, await session.readOutput({ after, maxBytes }));
    } catch (error) {
      if (!(error instanceof CursorError)) throw error;
      sendReadError(context.response, error.code, error.message);
    }
  });
}

function readableSession(sessionManager: SessionManager, context: RequestContext, id: string): Session | undefined {
  context.response.setHeader("Cache-Control", "no-store");
  if (presentsEventCapability(sessionManager, context)) {
    sendReadError(context.response, "access_denied", "a session event token does not grant reading output");
    return undefined;
  }
  const session = sessionManager.get(id);
  if (session === undefined) sendReadError(context.response, "session_not_found", "session not found");
  return session;
}

function presentsEventCapability(sessionManager: SessionManager, { request, url }: RequestContext): boolean {
  return url.searchParams.has("token")
    || sessionManager.getByEventToken(extractBearerToken(request.headers.authorization)) !== undefined;
}

function parseHistoryQuery(parameters: URLSearchParams): HistoryQuery | undefined {
  const lines = parameters.get("lines") ?? String(SESSION_HISTORY_LIMITS.defaultLines);
  const buffer = parameters.get("buffer") ?? "active";
  if (!/^[1-9]\d*$/.test(lines) || Number(lines) > SESSION_HISTORY_LIMITS.maxLines) return undefined;
  if (!Value.Check(SessionHistoryBufferSchema, buffer)) return undefined;
  return { lines: Number(lines), buffer };
}

function parseMaxBytes(parameters: URLSearchParams): number | undefined {
  const maxBytes = parameters.get("maxBytes") ?? String(SESSION_OUTPUT_LIMITS.maxBytes);
  if (!/^(0|[1-9]\d*)$/.test(maxBytes) || Number(maxBytes) > SESSION_OUTPUT_LIMITS.maxBytes) return undefined;
  return Number(maxBytes);
}

function sendReadError(response: ServerResponse, code: SessionReadErrorCode, error: string): void {
  sendJson(response, STATUS_BY_CODE[code], { error, code } satisfies SessionReadError);
}
