import { DirectoryUnavailableError, type DirectoryBrowser } from "../directory-browser.js";
import type { WorkspaceManager } from "../workspace-manager.js";
import { registerRoute, sendError, sendJson, type HttpRouter } from "./utils.js";

export function registerDirectoryRoutes(
  router: HttpRouter,
  dependencies: { directoryBrowser: DirectoryBrowser; workspaceManager: WorkspaceManager },
): void {
  const { directoryBrowser, workspaceManager } = dependencies;

  registerRoute(router, "GET", "/v1/directories", ({ response, url }) => {
    const workspaceId = url.searchParams.get("workspaceId");
    const workspace = workspaceId === null ? undefined : workspaceManager.get(workspaceId);
    if (workspaceId !== null && workspace === undefined) {
      sendError(response, 404, "workspace not found");
      return;
    }
    try {
      sendJson(response, 200, directoryBrowser.list(
        url.searchParams.get("path") ?? undefined,
        url.searchParams.get("q") ?? undefined,
        url.searchParams.get("cursor") ?? undefined,
        workspace?.realpath,
      ));
    } catch (error) {
      if (error instanceof DirectoryUnavailableError) sendError(response, 400, "directory unavailable");
      else throw error;
    }
  });
}
