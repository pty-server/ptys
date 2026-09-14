import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { defaultWorkspaceName, type Workspace, type WorkspaceKind } from "@pty-server/protocol";

export class DirectoryError extends Error {}
export class RelativePathError extends DirectoryError {}
export class DirectoryNotFoundError extends DirectoryError {}
export class NotADirectoryError extends DirectoryError {}
export class WorkspaceRootUnavailableError extends Error {}

export function resolveDirectory(path: string): string {
  let realpath: string;
  let directory: boolean;
  try {
    realpath = realpathSync(path);
    directory = statSync(realpath).isDirectory();
  } catch {
    throw new DirectoryNotFoundError(path);
  }
  if (!directory) throw new NotADirectoryError(path);
  return realpath;
}

export function resolveSessionCwd(workspace: Workspace, cwd: string | undefined): string {
  if (cwd !== undefined) return resolveDirectory(resolve(workspace.realpath, cwd));
  try {
    return resolveDirectory(workspace.realpath);
  } catch (error) {
    if (error instanceof DirectoryError) throw new WorkspaceRootUnavailableError(workspace.realpath);
    throw error;
  }
}

export class WorkspaceManager {
  private readonly workspaces = new Map<string, Workspace>();
  private defaultWorkspaceId: string | undefined;
  private readonly homeDirectory: () => string;

  constructor(homeDirectory: () => string = homedir) {
    this.homeDirectory = homeDirectory;
  }

  create(options: { path: string; kind?: WorkspaceKind; name?: string }): Workspace {
    if (!isAbsolute(options.path)) throw new RelativePathError(options.path);
    const realpath = resolveDirectory(options.path);
    const workspace: Workspace = {
      id: randomUUID(),
      kind: options.kind ?? "project",
      name: options.name ?? defaultWorkspaceName(realpath),
      path: options.path,
      realpath,
      createdAt: Date.now(),
    };
    this.workspaces.set(workspace.id, workspace);
    return workspace;
  }

  get(id: string): Workspace | undefined {
    return this.workspaces.get(id);
  }

  getOrCreateDefault(): Workspace {
    if (this.defaultWorkspaceId !== undefined) {
      const workspace = this.get(this.defaultWorkspaceId);
      if (workspace !== undefined) return workspace;
    }
    const home = this.homeDirectory();
    let workspace: Workspace;
    try {
      workspace = this.create({ path: home, kind: "runner", name: "default" });
    } catch (error) {
      if (error instanceof DirectoryError) throw new WorkspaceRootUnavailableError(home);
      throw error;
    }
    this.defaultWorkspaceId = workspace.id;
    return workspace;
  }

  delete(id: string): boolean {
    return this.workspaces.delete(id);
  }

  list(): Workspace[] {
    return [...this.workspaces.values()];
  }
}
