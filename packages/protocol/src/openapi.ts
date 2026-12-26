import {
  CreateSessionRequestSchema,
  CreateWorkspaceRequestSchema,
  DirectoryListingSchema,
  EventAcceptedSchema,
  EventInputSchema,
  ErrorResponseSchema,
  ExecSessionRequestSchema,
  ExecSessionResponseSchema,
  OriginRequestSchema,
  OriginsResponseSchema,
  PublishEventRequestSchema,
  ReportEndpointRequestSchema,
  ServerInfoSchema,
  SESSION_HISTORY_LIMITS,
  SESSION_OUTPUT_LIMITS,
  SessionHistoryBufferSchema,
  SessionHistorySchema,
  SessionOutputSchema,
  SessionReadErrorSchema,
  SessionSchema,
  SignalSessionRequestSchema,
  UpdateSessionRequestSchema,
  WorkspaceSchema,
} from "./schemas.js";

export interface ApiDocumentOptions {
  version: string;
}

type Document = Record<string, unknown>;

const json = (schema: unknown): Document => ({
  content: { "application/json": { schema } },
});

const ref = (name: string): Document => ({ $ref: `#/components/schemas/${name}` });

const errorResponse = (description: string): Document => ({
  description,
  ...json(ref("ErrorResponse")),
});

const sessionReadError = (description: string): Document => ({
  description,
  ...json(ref("SessionReadError")),
});

const responses = (success: Record<string, unknown>, errors: Record<string, string>): Document => ({
  ...success,
  ...Object.fromEntries(Object.entries(errors).map(([status, description]) => [status, errorResponse(description)])),
});

const authenticated = [{ bearerAuth: [] }];

const sessionReadAccess = "Requires the same access as attaching to the session; the event token in `PTYS_EVENT_ENDPOINT` never grants it. Available from protocol minor 5.";

export function createOpenApiDocument({ version }: ApiDocumentOptions): Document {
  const commonErrors = { "401": "Missing or invalid bearer token", "500": "Internal server error" };
  return {
    openapi: "3.1.0",
    info: {
      title: "ptys HTTP API",
      version,
      description: "HTTP control plane for ptys sessions. The terminal stream is documented separately in AsyncAPI.",
      license: { name: "MIT", url: "https://opensource.org/license/mit" },
    },
    servers: [{ url: "/", description: "The ptys server being addressed" }],
    tags: [
      { name: "Server", description: "Server metadata" },
      { name: "Directories", description: "Browsable workspace directories" },
      { name: "Workspaces", description: "Workspace lifecycle" },
      { name: "Sessions", description: "Terminal session lifecycle" },
      { name: "Events", description: "In-session event emission" },
      { name: "Origins", description: "Browser origin allowlist" },
    ],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "Required unless the server was started with --no-auth." },
        eventCapability: { type: "apiKey", in: "query", name: "token", description: "Per-session capability injected through PTYS_EVENT_ENDPOINT." },
      },
      schemas: {
        Workspace: WorkspaceSchema,
        DirectoryListing: DirectoryListingSchema,
        Session: SessionSchema,
        ServerInfo: ServerInfoSchema,
        ErrorResponse: ErrorResponseSchema,
        CreateWorkspaceRequest: CreateWorkspaceRequestSchema,
        CreateSessionRequest: CreateSessionRequestSchema,
        SignalSessionRequest: SignalSessionRequestSchema,
        UpdateSessionRequest: UpdateSessionRequestSchema,
        ExecSessionRequest: ExecSessionRequestSchema,
        ExecSessionResponse: ExecSessionResponseSchema,
        EventInput: EventInputSchema,
        PublishEventRequest: PublishEventRequestSchema,
        ReportEndpointRequest: ReportEndpointRequestSchema,
        EventAccepted: EventAcceptedSchema,
        SessionHistory: SessionHistorySchema,
        SessionOutput: SessionOutputSchema,
        SessionReadError: SessionReadErrorSchema,
        OriginRequest: OriginRequestSchema,
        OriginsResponse: OriginsResponseSchema,
      },
    },
    paths: {
      "/v1/info": {
        get: {
          tags: ["Server"],
          operationId: "getServerInfo",
          summary: "Get server metadata",
          security: authenticated,
          responses: responses({ "200": { description: "Server metadata", ...json(ref("ServerInfo")) } }, commonErrors),
        },
      },
      "/v1/events": {
        post: {
          tags: ["Events"],
          operationId: "publishSessionEvent",
          summary: "Publish an event from a session",
          description: "Requires the per-session event capability injected as the `token` query parameter in `PTYS_EVENT_ENDPOINT`.",
          security: [{ eventCapability: [] }],
          parameters: [{ name: "token", in: "query", required: true, schema: { type: "string" }, description: "Session event capability" }],
          requestBody: { required: true, ...json(ref("PublishEventRequest")) },
          responses: responses({
            "202": { description: "Event accepted", ...json(ref("EventAccepted")) },
            "200": { description: "Request reply", ...json({ type: "object", required: ["event"], properties: { event: ref("EventInput") } }) },
          }, { "400": "Invalid event", "401": "Invalid event capability", "409": "No event subscriber or session exited", "504": "Event request timed out", "500": "Internal server error" }),
        },
      },
      "/v1/events/endpoints": {
        post: {
          tags: ["Events"],
          operationId: "reportSessionEndpoint",
          summary: "Report a URL the session serves",
          description: "Adds the URL to the session's `endpoints` as `reported`. Requires the per-session event capability injected as the `token` query parameter in `PTYS_EVENT_ENDPOINT`. Available from protocol minor 4.",
          security: [{ eventCapability: [] }],
          parameters: [{ name: "token", in: "query", required: true, schema: { type: "string" }, description: "Session event capability" }],
          requestBody: { required: true, ...json(ref("ReportEndpointRequest")) },
          responses: responses({
            "204": { description: "Endpoint recorded" },
          }, { "400": "Invalid URL", "401": "Invalid event capability", "409": "Session exited", "500": "Internal server error" }),
        },
      },
      "/v1/config/origins": {
        get: {
          tags: ["Origins"],
          operationId: "listAllowedOrigins",
          summary: "List allowed browser origins",
          security: authenticated,
          responses: responses({ "200": { description: "Allowed origins", ...json(ref("OriginsResponse")) } }, commonErrors),
        },
        post: {
          tags: ["Origins"],
          operationId: "allowOrigin",
          summary: "Allow a browser origin immediately",
          description: "Changes are in-memory only and are lost when the server stops.",
          security: authenticated,
          requestBody: { required: true, ...json(ref("OriginRequest")) },
          responses: responses({
            "201": { description: "Origin allowed", ...json(ref("OriginsResponse")) },
            "200": { description: "Origin was already allowed", ...json(ref("OriginsResponse")) },
          }, { ...commonErrors, "400": "Invalid origin" }),
        },
        delete: {
          tags: ["Origins"],
          operationId: "removeOrigin",
          summary: "Remove a browser origin immediately",
          description: "Changes are in-memory only and are lost when the server stops.",
          security: authenticated,
          parameters: [{ name: "origin", in: "query", required: true, schema: { type: "string" } }],
          responses: responses({ "200": { description: "Origin removed", ...json(ref("OriginsResponse")) } }, { ...commonErrors, "400": "Invalid origin", "404": "Origin not found" }),
        },
      },
      "/v1/directories": {
        get: {
          tags: ["Directories"],
          operationId: "listDirectories",
          summary: "List accessible directories",
          security: authenticated,
          parameters: [
            { name: "workspaceId", in: "query", required: false, schema: { type: "string" }, description: "Scope the listing to a workspace, whose root counts as an additional browse root." },
            { name: "path", in: "query", required: false, schema: { type: "string" }, description: "Directory to list. When omitted, lists the browse roots, or the workspace root when `workspaceId` is given." },
            { name: "q", in: "query", required: false, schema: { type: "string" }, description: "Case-insensitive directory-name filter." },
            { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "Opaque pagination cursor returned by a prior response." },
          ],
          responses: responses({ "200": { description: "Directory listing", ...json(ref("DirectoryListing")) } }, { ...commonErrors, "400": "Directory is unavailable or the query is invalid", "404": "Workspace not found" }),
        },
      },
      "/v1/workspaces": {
        get: {
          tags: ["Workspaces"],
          operationId: "listWorkspaces",
          summary: "List workspaces",
          security: authenticated,
          responses: responses({ "200": { description: "Workspaces", ...json({ type: "array", items: ref("Workspace") }) } }, commonErrors),
        },
        post: {
          tags: ["Workspaces"],
          operationId: "createWorkspace",
          summary: "Create a workspace",
          description: "Every call creates a new workspace, so several may share one directory. `kind` defaults to `project`.",
          security: authenticated,
          requestBody: { required: true, ...json(ref("CreateWorkspaceRequest")) },
          responses: responses({ "200": { description: "Workspace", ...json(ref("Workspace")) } }, { ...commonErrors, "400": "Path is missing, relative, does not exist, or is not a directory" }),
        },
      },
      "/v1/workspaces/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Workspace identifier" }],
        delete: {
          tags: ["Workspaces"],
          operationId: "deleteWorkspace",
          summary: "Delete a workspace with no running sessions",
          description: "Refused while any session in the workspace is running. Exited sessions retained in the workspace are removed with it. Deleting the default runner is allowed; the next session created without `workspaceId` recreates it. Available from protocol minor 2.",
          security: authenticated,
          responses: responses({ "204": { description: "Workspace deleted" } }, { ...commonErrors, "404": "Workspace not found", "409": "Workspace has running sessions" }),
        },
      },
      "/v1/sessions": {
        get: {
          tags: ["Sessions"],
          operationId: "listSessions",
          summary: "List sessions",
          security: authenticated,
          parameters: [{ name: "workspaceId", in: "query", required: false, schema: { type: "string" } }],
          responses: responses({ "200": { description: "Sessions", ...json({ type: "array", items: ref("Session") }) } }, commonErrors),
        },
        post: {
          tags: ["Sessions"],
          operationId: "createSession",
          summary: "Create a terminal session",
          description: "When omitted, `cmd` defaults to the server user's shell, `workspaceId` to the default runner workspace rooted at the server user's home directory, and `cwd` to the workspace root.",
          security: authenticated,
          requestBody: { required: true, ...json(ref("CreateSessionRequest")) },
          responses: responses({ "200": { description: "Session", ...json(ref("Session")) } }, {
            ...commonErrors,
            "400": "Invalid session request, or cwd does not exist or is not a directory",
            "404": "Workspace not found",
            "409": "Workspace root unavailable",
          }),
        },
      },
      "/v1/sessions/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Session identifier" }],
        get: {
          tags: ["Sessions"],
          operationId: "getSession",
          summary: "Get a session",
          security: authenticated,
          responses: responses({ "200": { description: "Session", ...json(ref("Session")) } }, { ...commonErrors, "404": "Session not found" }),
        },
        patch: {
          tags: ["Sessions"],
          operationId: "updateSession",
          summary: "Rename a session or move it to another workspace",
          description: "Pass `name`, `workspaceId`, or both. A move keeps the process running and applies to exited sessions too. Nothing changes when the target workspace does not exist. Moving is available from protocol minor 3.",
          security: authenticated,
          requestBody: { required: true, ...json(ref("UpdateSessionRequest")) },
          responses: responses({ "200": { description: "Updated session", ...json(ref("Session")) } }, { ...commonErrors, "400": "Neither name nor workspaceId is given", "404": "Session or workspace not found" }),
        },
        delete: {
          tags: ["Sessions"],
          operationId: "deleteSession",
          summary: "Stop a running session or remove an exited session",
          description: "A running session receives the requested signal. An exited session is removed from retained history immediately.",
          security: authenticated,
          parameters: [{ name: "signal", in: "query", required: false, schema: { type: "string", default: "SIGTERM" } }],
          responses: responses({ "204": { description: "Session stopped or removed" } }, { ...commonErrors, "404": "Session not found" }),
        },
      },
      "/v1/sessions/{id}/signal": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Session identifier" }],
        post: {
          tags: ["Sessions"],
          operationId: "signalSession",
          summary: "Send a signal to a session",
          security: authenticated,
          requestBody: { required: true, ...json(ref("SignalSessionRequest")) },
          responses: responses({ "204": { description: "Signal sent" } }, { ...commonErrors, "400": "Signal is missing", "404": "Session not found" }),
        },
      },
      "/v1/sessions/{id}/exec": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Session identifier" }],
        post: {
          tags: ["Sessions"],
          operationId: "execInSession",
          summary: "Run a one-shot command in a session's context",
          description: [
            "Runs `cmd` with `args` as discrete arguments - no shell is involved - in the session's environment, and buffers the output.",
            "A command that cannot be spawned at all, such as a missing binary, is reported as `200` with `code: null` and the reason in `stderr`, so a client can tell a missing tool from a broken endpoint.",
            "A command that exceeds the output cap or the timeout is signalled rather than left running, so `truncated` or `timedOut` arrives with the signal that stopped it instead of an exit status.",
            "The whole route is absent, answering `404`, on a server started with `--disable-exec`; `GET /v1/info` advertises `exec` in `capabilities` when it is available.",
          ].join(" "),
          security: authenticated,
          requestBody: { required: true, ...json(ref("ExecSessionRequest")) },
          responses: responses({ "200": { description: "Command result", ...json(ref("ExecSessionResponse")) } }, {
            ...commonErrors,
            "400": "Command is missing or the request is invalid",
            "404": "Session not found, or exec is disabled on this server",
            "409": "Session has exited",
            "429": "Too many concurrent commands",
          }),
        },
      },
      "/v1/sessions/{id}/history": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Session identifier" }],
        get: {
          tags: ["Sessions"],
          operationId: "readSessionHistory",
          summary: "Read a session's rendered history as plain text",
          description: [
            "Returns the newest lines of the terminal's scrollback and screen as they are displayed now: overwritten and erased text is gone, wrapped rows are joined, trailing blanks and the empty rows at the bottom of the screen are left out, and no control characters remain.",
            `Limited to \`lines\` and ${SESSION_HISTORY_LIMITS.maxBytes} bytes of text, newest first; \`truncated\` tells when that left something out, and there is no way to page further back.`,
            "Rows that a program rewrote in place after a long line had wrapped across them may still be joined. While a full-screen program has the alternate screen active, only that screen is returned, because it has no scrollback; `buffer=normal` returns the history behind it.",
            "`cursor` marks the printed output this response covers, so reading `/v1/sessions/{id}/output` with it continues without a gap or a repeat.",
            "Exited sessions can be read until they are removed.",
            sessionReadAccess,
          ].join(" "),
          security: authenticated,
          parameters: [
            { name: "lines", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: SESSION_HISTORY_LIMITS.maxLines, default: SESSION_HISTORY_LIMITS.defaultLines }, description: "Most lines to return, counted after wrapped rows are joined." },
            { name: "buffer", in: "query", required: false, schema: { ...SessionHistoryBufferSchema, default: "active" }, description: "`active` reads what is displayed, `normal` the normal buffer even while the alternate screen is active." },
          ],
          responses: {
            ...responses({ "200": { description: "Rendered history", ...json(ref("SessionHistory")) } }, commonErrors),
            "400": sessionReadError("Invalid lines or buffer (`invalid_request`)"),
            "403": sessionReadError("A session event token was presented (`access_denied`)"),
            "404": sessionReadError("Session never existed on this server run or was removed (`session_not_found`)"),
          },
        },
      },
      "/v1/sessions/{id}/output": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Session identifier" }],
        get: {
          tags: ["Sessions"],
          operationId: "readSessionOutput",
          summary: "Read what a session printed after a cursor as plain text",
          description: [
            "Returns the text the session printed, in the order it was printed, with escape sequences removed. Reads are consecutive: the text of a read followed by the text of a read from its `cursor` is exactly what one longer read would have returned, so a match may span two responses.",
            "This is the printed stream, not the display. Rewritten text such as a progress bar is kept once per rewrite: a cursor that moves back or to another row starts a new line, and one that moves right leaves blanks, counted as if every character were one column wide. Repaints by full-screen programs therefore appear as fragments; use the rendered history for what is displayed. Text cleared from the screen stays readable here while it is retained.",
            `The server retains about the last ${SESSION_OUTPUT_LIMITS.retainedBytes} bytes per session and returns at most ${SESSION_OUTPUT_LIMITS.maxBytes} bytes per response; while \`truncated\` is true, read again from the new \`cursor\`.`,
            "Exited sessions can be read until they are removed.",
            sessionReadAccess,
          ].join(" "),
          security: authenticated,
          parameters: [
            { name: "after", in: "query", required: false, schema: { type: "string" }, description: "Cursor from an earlier history or output response for this session. When omitted, reading starts at the oldest retained output." },
            { name: "maxBytes", in: "query", required: false, schema: { type: "integer", minimum: 0, maximum: SESSION_OUTPUT_LIMITS.maxBytes, default: SESSION_OUTPUT_LIMITS.maxBytes }, description: "Most UTF-8 bytes of text to return, cut at a character boundary. The `cursor` is right after the returned text, so a client that found something in a response can get the cursor at its end by reading again up to there. 0 returns a cursor and no text." },
          ],
          responses: {
            ...responses({ "200": { description: "Printed output", ...json(ref("SessionOutput")) } }, commonErrors),
            "400": sessionReadError("The cursor is malformed (`invalid_cursor`) or `maxBytes` is invalid (`invalid_request`)"),
            "403": sessionReadError("A session event token was presented (`access_denied`)"),
            "404": sessionReadError("Session never existed on this server run or was removed (`session_not_found`)"),
            "409": sessionReadError("The cursor belongs to another session, or to a session of an earlier server run (`foreign_cursor`)"),
            "410": sessionReadError("Output after the cursor is no longer retained (`expired_cursor`)"),
          },
        },
      },
    },
  };
}
