import { featureSupport, PROTOCOL_MINOR, PROTOCOL_VERSION, serverProtocolLevel, type ProtocolFeature } from "@pty-server/protocol";
import { DEFAULT_INSTANCE } from "../paths.js";
import type { ApiClient } from "./api-client.js";
import type { ServerTarget } from "./target.js";

export class UnsupportedServerError extends Error {}

export async function requireFeature(client: ApiClient, target: ServerTarget, feature: ProtocolFeature): Promise<void> {
  const level = serverProtocolLevel(await client.getServerInfo());
  const support = featureSupport(level, feature);
  if (support === "supported") return;
  const server = `${level.major}.${level.minor}`;
  const problem = support === "incompatible"
    ? `server speaks protocol ${server}, this CLI speaks ${PROTOCOL_VERSION}.${PROTOCOL_MINOR}`
    : `server protocol ${server} does not support ${feature}`;
  throw new UnsupportedServerError(`ptys: ${problem}; ${upgradeHint(target, level.major)}`);
}

function upgradeHint(target: ServerTarget, serverMajor: number): string {
  if (serverMajor > PROTOCOL_VERSION) return "upgrade this ptys CLI";
  if (target.socketPath === undefined) return "upgrade or restart ptys on the server host";
  const instance = target.instance === undefined || target.instance === DEFAULT_INSTANCE ? "" : ` --instance ${target.instance}`;
  return `if you just upgraded ptys, run \`ptys server restart${instance}\``;
}
