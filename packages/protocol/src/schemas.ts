import { Type, type Static } from "@sinclair/typebox";

const requestObjectOptions = { additionalProperties: true };

export const PROTOCOL_VERSION = 1;

export const PROTOCOL_MINOR = 5;

export const PositiveIntegerSchema = Type.Integer({ minimum: 1 });

export const WorkspaceKindSchema = Type.Union([Type.Literal("project"), Type.Literal("runner")]);
export type WorkspaceKind = Static<typeof WorkspaceKindSchema>;

export const WorkspaceSchema = Type.Object({
  id: Type.String(),
  kind: WorkspaceKindSchema,
  name: Type.String(),
  path: Type.String(),
  realpath: Type.String(),
  createdAt: Type.Number(),
}, { $id: "Workspace" });
export type Workspace = Static<typeof WorkspaceSchema>;

export const DirectoryEntrySchema = Type.Object({
  name: Type.String(),
  path: Type.String(),
}, { $id: "DirectoryEntry" });
export type DirectoryEntry = Static<typeof DirectoryEntrySchema>;

export const DirectoryListingSchema = Type.Object({
  current: Type.Optional(DirectoryEntrySchema),
  breadcrumbs: Type.Array(DirectoryEntrySchema),
  entries: Type.Array(DirectoryEntrySchema),
  nextCursor: Type.Optional(Type.String()),
}, { $id: "DirectoryListing" });
export type DirectoryListing = Static<typeof DirectoryListingSchema>;

export const SessionExitedSchema = Type.Object({
  code: Type.Number(),
  signal: Type.Optional(Type.Number()),
  at: Type.Number(),
}, { $id: "SessionExited" });

export const SessionEndpointSourceSchema = Type.Union([
  Type.Literal("socket"),
  Type.Literal("output"),
  Type.Literal("reported"),
], { description: "Where the URL came from: `reported` by `ptys endpoint`, printed in the session `output`, or only a listening `socket` with no URL." });
export type SessionEndpointSource = Static<typeof SessionEndpointSourceSchema>;

export const SessionEndpointSchema = Type.Object({
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  bind: Type.Array(Type.String(), {
    description: "Addresses a process of the session listens on for this port. Empty while the port is known only from a URL.",
  }),
  url: Type.Optional(Type.String({
    description: "URL as reported or printed. A loopback or wildcard host means the server host, so a remote client substitutes its own name for it.",
  })),
  source: SessionEndpointSourceSchema,
  firstSeen: Type.Number(),
}, { $id: "SessionEndpoint" });
export type SessionEndpoint = Static<typeof SessionEndpointSchema>;

export const StringRecordSchema = Type.Record(Type.String(), Type.String(), { $id: "StringRecord" });

export const SessionSchema = Type.Object({
  id: Type.String(),
  workspaceId: Type.String(),
  name: Type.Optional(Type.String()),
  cmd: Type.String(),
  args: Type.Array(Type.String()),
  env: StringRecordSchema,
  cols: PositiveIntegerSchema,
  rows: PositiveIntegerSchema,
  followSize: Type.Optional(Type.Boolean()),
  createdAt: Type.Number(),
  pid: Type.Integer(),
  cwd: Type.String(),
  process: Type.Optional(Type.String({ description: "Foreground process name, read live; absent once the session has exited." })),
  exited: Type.Optional(SessionExitedSchema),
  endpoints: Type.Optional(Type.Array(SessionEndpointSchema, {
    description: "Network endpoints the session exposes, in the order they were first seen. Cleared when the session exits. Available from protocol minor 4.",
  })),
}, { $id: "Session" });
export type Session = Static<typeof SessionSchema>;

export const ServerInfoSchema = Type.Object({
  version: Type.String(),
  protocol: Type.Integer(),
  protocolMinor: Type.Optional(Type.Integer({
    minimum: 0,
    description: "Additive protocol revision within `protocol`. Absent on servers predating the field, which count as 0.",
  })),
  serverId: Type.String(),
  uptime: Type.Number(),
  sessions: Type.Integer(),
  user: Type.String(),
  workspaces: Type.Integer(),
  capabilities: Type.Optional(Type.Array(Type.String(), {
    description: "Optional server features that are enabled. Absent on servers predating the field; empty when every optional feature is disabled.",
  })),
}, { $id: "ServerInfo" });
export type ServerInfo = Static<typeof ServerInfoSchema>;

export const ErrorResponseSchema = Type.Object({
  error: Type.String(),
}, { $id: "ErrorResponse" });
export type ErrorResponse = Static<typeof ErrorResponseSchema>;

export const SESSION_HISTORY_LIMITS = { defaultLines: 200, maxLines: 10_000, maxBytes: 1024 * 1024 } as const;
export const SESSION_OUTPUT_LIMITS = { maxBytes: 256 * 1024, retainedBytes: 1024 * 1024 } as const;

export const SessionHistoryBufferSchema = Type.Union([Type.Literal("active"), Type.Literal("normal")]);
export type SessionHistoryBuffer = Static<typeof SessionHistoryBufferSchema>;

const SessionReadProperties = {
  sessionId: Type.String(),
  cursor: Type.String({
    description: "Opaque position in the session's printed output, right after everything this response covers. Pass it as `after` to read what came next.",
  }),
  alternateScreen: Type.Boolean({
    description: "Whether a full-screen program such as vim or tmux has the alternate screen active.",
  }),
  exited: Type.Optional(SessionExitedSchema),
};

export const SessionHistorySchema = Type.Object({
  ...SessionReadProperties,
  lines: Type.Array(Type.String(), {
    description: "Rendered lines, oldest first, with wrapped rows joined and trailing blanks removed.",
  }),
  truncated: Type.Boolean({
    description: "True when the line or byte limit left out older lines. When the newest line alone exceeds the byte limit, only its end is returned.",
  }),
  oldestDropped: Type.Boolean({
    description: "True once the session's oldest lines are gone because the scrollback overflowed or was cleared. Text erased from the screen is not counted.",
  }),
}, { $id: "SessionHistory" });
export type SessionHistory = Static<typeof SessionHistorySchema>;

export const SessionOutputSchema = Type.Object({
  ...SessionReadProperties,
  startCursor: Type.String({
    description: "Position right before `text`: the `after` that was passed, or the start of the oldest retained output.",
  }),
  text: Type.String({ description: "Printed text, oldest first, with `\\n` as the only control character." }),
  truncated: Type.Boolean({
    description: "True when more output is already retained after `cursor`. While false on a session with `exited`, nothing more will follow.",
  }),
  oldestDropped: Type.Boolean({
    description: "True once the start of the session's printed output is no longer retained.",
  }),
}, { $id: "SessionOutput" });
export type SessionOutput = Static<typeof SessionOutputSchema>;

export const SessionReadErrorCodeSchema = Type.Union([
  Type.Literal("invalid_request"),
  Type.Literal("invalid_cursor"),
  Type.Literal("foreign_cursor"),
  Type.Literal("expired_cursor"),
  Type.Literal("session_not_found"),
  Type.Literal("access_denied"),
]);
export type SessionReadErrorCode = Static<typeof SessionReadErrorCodeSchema>;

export const SessionReadErrorSchema = Type.Object({
  error: Type.String(),
  code: SessionReadErrorCodeSchema,
}, { $id: "SessionReadError" });
export type SessionReadError = Static<typeof SessionReadErrorSchema>;

export const CreateWorkspaceRequestSchema = Type.Object({
  path: Type.String({ minLength: 1, description: "Absolute path of the workspace root." }),
  kind: Type.Optional(WorkspaceKindSchema),
  name: Type.Optional(Type.String({ minLength: 1, description: "Defaults to the last segment of the root's realpath." })),
}, { $id: "CreateWorkspaceRequest", ...requestObjectOptions });
export type CreateWorkspaceRequest = Static<typeof CreateWorkspaceRequestSchema>;

export const CreateSessionRequestSchema = Type.Object({
  workspaceId: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String({
    minLength: 1,
    description: "Starting directory: absolute, or relative to the workspace root. Defaults to the workspace root.",
  })),
  cmd: Type.Optional(Type.String({ minLength: 1 })),
  args: Type.Optional(Type.Array(Type.String())),
  env: Type.Optional(StringRecordSchema),
  cols: PositiveIntegerSchema,
  rows: PositiveIntegerSchema,
  name: Type.Optional(Type.String()),
  followSize: Type.Optional(Type.Boolean()),
}, { $id: "CreateSessionRequest", ...requestObjectOptions });
export type CreateSessionRequest = Static<typeof CreateSessionRequestSchema>;

export const SignalSessionRequestSchema = Type.Object({
  signal: Type.String({ minLength: 1 }),
}, { $id: "SignalSessionRequest", ...requestObjectOptions });
export type SignalSessionRequest = Static<typeof SignalSessionRequestSchema>;

export const ExecSessionRequestSchema = Type.Object({
  cmd: Type.String({ minLength: 1 }),
  args: Type.Optional(Type.Array(Type.String())),
  cwd: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("live")], {
    description: "Working directory: the session's spawn directory, or the pty's current directory so it follows cd.",
  })),
  stdin: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 60_000 })),
}, { $id: "ExecSessionRequest", ...requestObjectOptions });
export type ExecSessionRequest = Static<typeof ExecSessionRequestSchema>;

export const ExecSessionResponseSchema = Type.Object({
  code: Type.Union([Type.Integer(), Type.Null()], {
    description: "Exit status, or null when the command could not be spawned at all.",
  }),
  signal: Type.Optional(Type.String()),
  stdout: Type.String(),
  stderr: Type.String(),
  cwd: Type.String({ description: "The directory the command actually ran in, which reveals a live-cwd fallback." }),
  truncated: Type.Boolean({ description: "True when output reached the cap, which also stops the command." }),
  timedOut: Type.Boolean(),
  durationMs: Type.Number(),
}, { $id: "ExecSessionResponse" });
export type ExecSessionResponse = Static<typeof ExecSessionResponseSchema>;

export const UpdateSessionRequestSchema = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1 })),
  workspaceId: Type.Optional(Type.String({ minLength: 1, description: "Moves the session into this workspace without restarting it. Available from protocol minor 3." })),
},{ $id: "UpdateSessionRequest", ...requestObjectOptions });
export type UpdateSessionRequest = Static<typeof UpdateSessionRequestSchema>;

export const OriginRequestSchema = Type.Object({
  origin: Type.String({ minLength: 1 }),
}, { $id: "OriginRequest", ...requestObjectOptions });
export type OriginRequest = Static<typeof OriginRequestSchema>;

export const OriginsResponseSchema = Type.Object({
  origins: Type.Array(Type.String()),
}, { $id: "OriginsResponse" });
export type OriginsResponse = Static<typeof OriginsResponseSchema>;

const ListenerProperties = {
  host: Type.String({ minLength: 1 }),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
};

export const ListenerSchema = Type.Object(ListenerProperties, { $id: "Listener" });
export type Listener = Static<typeof ListenerSchema>;

export const AddListenerRequestSchema = Type.Object(ListenerProperties, { $id: "AddListenerRequest", ...requestObjectOptions });
export type AddListenerRequest = Static<typeof AddListenerRequestSchema>;

export const ListenersResponseSchema = Type.Object({
  listeners: Type.Array(ListenerSchema),
  token: Type.Optional(Type.String()),
}, { $id: "ListenersResponse" });
export type ListenersResponse = Static<typeof ListenersResponseSchema>;

const EventPayloadProperties = {
  type: Type.String({ minLength: 1 }),
  data: Type.Unknown(),
};

export const EventInputSchema = Type.Object(EventPayloadProperties, { $id: "EventInput", ...requestObjectOptions });
export type EventInput = Static<typeof EventInputSchema>;

export const EventEnvelopeSchema = Type.Object({
  sessionId: Type.String(),
  ...EventPayloadProperties,
}, { $id: "EventEnvelope", ...requestObjectOptions });
export type EventEnvelope = Static<typeof EventEnvelopeSchema>;

export const PublishEventRequestSchema = Type.Object({
  ...EventPayloadProperties,
  request: Type.Optional(Type.Boolean()),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 0, maximum: 300 })),
}, { $id: "PublishEventRequest", ...requestObjectOptions });
export type PublishEventRequest = Static<typeof PublishEventRequestSchema>;

export const ReportEndpointRequestSchema = Type.Object({
  url: Type.String({ minLength: 1, description: "An http or https URL the session serves." }),
}, { $id: "ReportEndpointRequest", ...requestObjectOptions });
export type ReportEndpointRequest = Static<typeof ReportEndpointRequestSchema>;

export const EventAcceptedSchema = Type.Object({
  delivered: Type.Integer({ minimum: 0 }),
}, { $id: "EventAccepted" });
export type EventAccepted = Static<typeof EventAcceptedSchema>;

export const ResizeControlSchema = Type.Object({
  t: Type.Literal("resize"),
  cols: PositiveIntegerSchema,
  rows: PositiveIntegerSchema,
}, { $id: "ResizeControl", additionalProperties: true });
export type ResizeControl = Static<typeof ResizeControlSchema>;

export const SignalControlSchema = Type.Object({
  t: Type.Literal("signal"),
  sig: Type.String({ minLength: 1 }),
}, { $id: "SignalControl", additionalProperties: true });
export type SignalControl = Static<typeof SignalControlSchema>;

export const ClientControlMessageSchema = Type.Union([
  ResizeControlSchema,
  SignalControlSchema,
], { $id: "ClientControlMessage" });
export type ClientControlMessage = Static<typeof ClientControlMessageSchema>;

export const ReadyControlSchema = Type.Object({
  t: Type.Literal("ready"),
  protocol: Type.Integer(),
  sessionId: Type.String(),
  cols: PositiveIntegerSchema,
  rows: PositiveIntegerSchema,
}, { $id: "ReadyControl" });
export type ReadyControl = Static<typeof ReadyControlSchema>;

export const ResizedControlSchema = Type.Object({
  t: Type.Literal("resized"),
  cols: PositiveIntegerSchema,
  rows: PositiveIntegerSchema,
}, { $id: "ResizedControl" });
export type ResizedControl = Static<typeof ResizedControlSchema>;

export const ExitControlSchema = Type.Object({
  t: Type.Literal("exit"),
  code: Type.Number(),
  signal: Type.Optional(Type.Number()),
}, { $id: "ExitControl" });
export type ExitControl = Static<typeof ExitControlSchema>;

export const ErrorControlSchema = Type.Object({
  t: Type.Literal("error"),
  reason: Type.String(),
}, { $id: "ErrorControl" });
export type ErrorControl = Static<typeof ErrorControlSchema>;

export interface EventNotificationControl {
  t: "event";
  event: EventEnvelope;
  requestId?: never;
  ttl?: never;
}

export interface EventRequestControl {
  t: "event";
  event: EventEnvelope;
  requestId: string;
  ttl: number;
}

export type EventControl = EventNotificationControl | EventRequestControl;

const EventFrameSchema = Type.Object({
  t: Type.Literal("event"),
  event: EventEnvelopeSchema,
}, { additionalProperties: true });

const EventNotificationControlSchema = Type.Intersect([
  EventFrameSchema,
  Type.Not(Type.Object({ requestId: Type.Unknown() })),
  Type.Not(Type.Object({ ttl: Type.Unknown() })),
]);

const EventRequestControlSchema = Type.Object({
  t: Type.Literal("event"),
  event: EventEnvelopeSchema,
  requestId: Type.String({ minLength: 1 }),
  ttl: Type.Number({ minimum: 0, description: "Request lifetime in seconds; zero means no timeout." }),
}, { additionalProperties: true });

export const EventControlSchema = Type.Union([
  EventNotificationControlSchema,
  EventRequestControlSchema,
], { $id: "EventControl" });

export const EventReplyControlSchema = Type.Object({
  t: Type.Literal("event.reply"),
  requestId: Type.String({ minLength: 1 }),
  event: EventInputSchema,
}, {
  $id: "EventReplyControl",
  additionalProperties: true,
  description: "The reply event is correlated by requestId and does not include a sessionId.",
});
export type EventReplyControl = Static<typeof EventReplyControlSchema>;

export const ServerControlMessageSchema = Type.Union([
  ReadyControlSchema,
  ResizedControlSchema,
  ExitControlSchema,
  ErrorControlSchema,
], { $id: "ServerControlMessage" });
export type ServerControlMessage = Static<typeof ServerControlMessageSchema>;

export const EventStreamServerMessageSchema = Type.Union([
  EventControlSchema,
  ErrorControlSchema,
], { $id: "EventStreamServerMessage" });
export type EventStreamServerMessage = Static<typeof EventStreamServerMessageSchema>;
