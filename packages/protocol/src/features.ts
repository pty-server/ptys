import { PROTOCOL_VERSION, type ServerInfo, type Workspace } from "./schemas.js";

export const PROTOCOL_FEATURES = {
  runners: 1,
  workspaceDelete: 2,
  sessionMove: 3,
  sessionEndpoints: 4,
  sessionHistory: 5,
} as const satisfies Record<string, number>;

export type ProtocolFeature = keyof typeof PROTOCOL_FEATURES;

export interface ProtocolLevel {
  major: number;
  minor: number;
}

export type FeatureSupport = "supported" | "legacy" | "incompatible";

export function serverProtocolLevel(info: Pick<ServerInfo, "protocol" | "protocolMinor">): ProtocolLevel {
  return { major: info.protocol, minor: info.protocolMinor ?? 0 };
}

export function featureSupport(server: ProtocolLevel, feature: ProtocolFeature): FeatureSupport {
  if (server.major !== PROTOCOL_VERSION) return "incompatible";
  return server.minor >= PROTOCOL_FEATURES[feature] ? "supported" : "legacy";
}

export function defaultWorkspaceName(root: string): string {
  return root.split(/[\\/]+/).filter((segment) => segment.length > 0).pop() ?? root;
}

export type LegacyWorkspace = Omit<Workspace, "kind" | "name"> & Partial<Pick<Workspace, "kind" | "name">>;

export function normalizeWorkspace(workspace: LegacyWorkspace): Workspace {
  return {
    ...workspace,
    kind: workspace.kind ?? "project",
    name: workspace.name ?? defaultWorkspaceName(workspace.realpath),
  };
}
