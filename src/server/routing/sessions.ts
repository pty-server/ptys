import { CreateSessionRequestSchema, ExecSessionRequestSchema, SignalSessionRequestSchema, UpdateSessionRequestSchema, type Workspace } from "@pty-server/protocol";
import { Value } from "@sinclair/typebox/value";
import type { EventHub } from "../event-hub.js";
import { ExecBusyError, type ExecRunner } from "../exec.js";
import { resolveLiveCwd } from "../proc-cwd.js";
import type { SessionManager } from "../session-manager.js";
import {
  DirectoryNotFoundError,
  NotADirectoryError,
  resolveSessionCwd,
  WorkspaceRootUnavailableError,
  type WorkspaceManager,
} from "../workspace-manager.js";
import { describeInvalidBody, readJsonBody, registerRoute, sendEmpty, sendError, sendJson, type HttpRouter } from "./utils.js";

export function registerSessionRoutes(
  router: HttpRouter,
  dependencies: {
    sessionManager: SessionManager;
    workspaceManager: WorkspaceManager;
    eventHub: EventHub;
    defaultShell: string;
    exec?: ExecRunner;
  },
): void {
  registerRoute(router, "POST", "/v1/sessions", async ({ request, response }) => {
    const body = await readJsonBody(request);
    if (!Value.Check(CreateSessionRequestSchema, body)) {
      sendError(response, 400, describeInvalidBody(CreateSessionRequestSchema, body, "cols and rows are required"));
      return;
    }
    let workspace: Workspace | undefined;
    try {
      workspace = body.workspaceId === undefined
        ? dependencies.workspaceManager.getOrCreateDefault()
        : dependencies.workspaceManager.get(body.workspaceId);
    } catch (error) {
      if (!(error instanceof WorkspaceRootUnavailableError)) throw error;
      sendError(response, 409, "the default workspace root, the server user's home directory, is unavailable; pass workspaceId");
      return;
    }
    if (workspace === undefined) {
      sendError(response, 404, "workspace not found");
      return;
    }
    let cwd: string;
    try {
      cwd = resolveSessionCwd(workspace, body.cwd);
    } catch (error) {
      if (error instanceof WorkspaceRootUnavailableError) sendError(response, 409, "workspace root no longer exists; pass cwd");
      else if (error instanceof NotADirectoryError) sendError(response, 400, "cwd is not a directory");
      else if (error instanceof DirectoryNotFoundError) sendError(response, 400, "cwd does not exist");
      else throw error;
      return;
    }
    const session = dependencies.sessionManager.create({
      workspaceId: workspace.id,
      cwd,
      cmd: body.cmd ?? dependencies.defaultShell,
      args: body.args,
      env: body.env,
      cols: body.cols,
      rows: body.rows,
      name: body.name,
      followSize: body.followSize,
    });
    sendJson(response, 200, session.toJSON());
  });

  registerRoute(router, "GET", "/v1/sessions", ({ response, url }) => {
    const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
    sendJson(response, 200, dependencies.sessionManager.list({ workspaceId }).map((session) => session.toJSON()));
  });

  registerRoute(router, "GET", "/v1/sessions/:id", ({ response }, { id }) => {
    const session = dependencies.sessionManager.get(id);
    if (session === undefined) sendError(response, 404, "session not found");
    else sendJson(response, 200, session.toJSON());
  });

  registerRoute(router, "PATCH", "/v1/sessions/:id", async ({ request, response }, { id }) => {
    const body = await readJsonBody(request);
    if (!Value.Check(UpdateSessionRequestSchema, body) || (body.name === undefined && body.workspaceId === undefined)) {
      sendError(response, 400, describeInvalidBody(UpdateSessionRequestSchema, body, "name or workspaceId is required"));
      return;
    }
    const { name, workspaceId } = body;
    const session = dependencies.sessionManager.get(id);
    if (session === undefined) {
      sendError(response, 404, "session not found");
      return;
    }
    if (workspaceId !== undefined && dependencies.workspaceManager.get(workspaceId) === undefined) {
      sendError(response, 404, "workspace not found");
      return;
    }
    dependencies.sessionManager.update(id, { name, workspaceId });
    sendJson(response, 200, session.toJSON());
    dependencies.eventHub.publish({
      sessionId: session.id,
      type: "session.updated",
      data: { ...(name === undefined ? {} : { name }), ...(workspaceId === undefined ? {} : { workspaceId }) },
    });
  });

  registerRoute(router, "DELETE", "/v1/sessions/:id", ({ response, url }, { id }) => {
    if (dependencies.sessionManager.delete(id, url.searchParams.get("signal") ?? "SIGTERM")) sendEmpty(response, 204);
    else sendError(response, 404, "session not found");
  });

  registerRoute(router, "POST", "/v1/sessions/:id/signal", async ({ request, response }, { id }) => {
    const body = await readJsonBody(request);
    if (!Value.Check(SignalSessionRequestSchema, body)) {
      sendError(response, 400, describeInvalidBody(SignalSessionRequestSchema, body, "signal is required"));
      return;
    }
    if (dependencies.sessionManager.signal(id, body.signal)) sendEmpty(response, 204);
    else sendError(response, 404, "session not found");
  });

  const exec = dependencies.exec;
  if (exec !== undefined) {
    registerRoute(router, "POST", "/v1/sessions/:id/exec", async ({ request, response }, { id }) => {
      const body = await readJsonBody(request);
      if (!Value.Check(ExecSessionRequestSchema, body)) {
        sendError(response, 400, describeInvalidBody(ExecSessionRequestSchema, body, "cmd is required"));
        return;
      }
      const session = dependencies.sessionManager.get(id);
      if (session === undefined) {
        sendError(response, 404, "session not found");
        return;
      }
      if (session.exited !== undefined) {
        sendError(response, 409, "session has exited");
        return;
      }
      const cwd = body.cwd === "live" ? await resolveLiveCwd(session.pid, session.cwd) : session.cwd;
      try {
        sendJson(response, 200, await exec.run(session.id, {
          cmd: body.cmd,
          args: body.args,
          cwd,
          env: session.environment,
          stdin: body.stdin,
          timeoutMs: body.timeoutMs,
        }));
      } catch (error) {
        if (!(error instanceof ExecBusyError)) throw error;
        sendError(response, 429, error.message);
      }
    });
  }
}
