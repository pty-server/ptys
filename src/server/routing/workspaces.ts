import { CreateWorkspaceRequestSchema } from "@pty-server/protocol";
import { Value } from "@sinclair/typebox/value";
import type { SessionManager } from "../session-manager.js";
import { DirectoryNotFoundError, NotADirectoryError, RelativePathError, type WorkspaceManager } from "../workspace-manager.js";
import { describeInvalidBody, readJsonBody, registerRoute, sendEmpty, sendError, sendJson, type HttpRouter } from "./utils.js";

export function registerWorkspaceRoutes(
  router: HttpRouter,
  dependencies: { workspaceManager: WorkspaceManager; sessionManager: SessionManager },
): void {
  const { workspaceManager, sessionManager } = dependencies;

  registerRoute(router, "POST", "/v1/workspaces", async ({ request, response }) => {
    const body = await readJsonBody(request);
    if (!Value.Check(CreateWorkspaceRequestSchema, body)) {
      sendError(response, 400, describeInvalidBody(CreateWorkspaceRequestSchema, body, "path is required"));
      return;
    }
    try {
      sendJson(response, 200, workspaceManager.create({ path: body.path, kind: body.kind, name: body.name }));
    } catch (error) {
      if (error instanceof RelativePathError) sendError(response, 400, "path must be absolute");
      else if (error instanceof NotADirectoryError) sendError(response, 400, "path is not a directory");
      else if (error instanceof DirectoryNotFoundError) sendError(response, 400, "path does not exist");
      else throw error;
    }
  });

  registerRoute(router, "GET", "/v1/workspaces", ({ response }) => {
    sendJson(response, 200, workspaceManager.list());
  });

  registerRoute(router, "DELETE", "/v1/workspaces/:id", ({ response }, { id }) => {
    if (workspaceManager.get(id) === undefined) {
      sendError(response, 404, "workspace not found");
      return;
    }
    const sessions = sessionManager.list({ workspaceId: id });
    if (sessions.some((session) => session.exited === undefined)) {
      sendError(response, 409, "workspace has running sessions");
      return;
    }
    for (const session of sessions) sessionManager.delete(session.id);
    workspaceManager.delete(id);
    sendEmpty(response, 204);
  });
}
