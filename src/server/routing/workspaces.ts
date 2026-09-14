import { CreateWorkspaceRequestSchema } from "@pty-server/protocol";
import { Value } from "@sinclair/typebox/value";
import { DirectoryNotFoundError, NotADirectoryError, RelativePathError, type WorkspaceManager } from "../workspace-manager.js";
import { describeInvalidBody, readJsonBody, registerRoute, sendError, sendJson, type HttpRouter } from "./utils.js";

export function registerWorkspaceRoutes(
  router: HttpRouter,
  dependencies: { workspaceManager: WorkspaceManager },
): void {
  const { workspaceManager } = dependencies;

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
}
