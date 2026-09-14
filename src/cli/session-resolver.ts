import type { ApiClient } from "./api-client.js";

type SelectorStep = "id-prefix" | "name";

interface Selectable {
  id: string;
  name?: string;
}

function describeCandidates(items: Selectable[]): string {
  return items
    .map((item) => `${item.id.slice(0, 8)}${item.name ? ` (${item.name})` : ""}`)
    .join(", ");
}

function selectByIdOrName<T extends Selectable>(items: T[], selector: string, label: string, order: SelectorStep[]): T {
  const exact = items.find((item) => item.id === selector);
  if (exact) {
    return exact;
  }

  for (const step of order) {
    const matches = step === "name"
      ? items.filter((item) => item.name === selector)
      : items.filter((item) => selector.length > 0 && item.id.startsWith(selector));
    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous ${label} ${step === "name" ? "name" : "id prefix"} "${selector}": ${describeCandidates(matches)}`);
    }
  }

  throw new Error(`No ${label} matches "${selector}"`);
}

export async function resolveSessionId(
  client: ApiClient,
  workspaceId: string | undefined,
  idPrefixOrName: string,
): Promise<string> {
  return selectByIdOrName(await client.listSessions(workspaceId), idPrefixOrName, "session", ["id-prefix", "name"]).id;
}

export async function resolveWorkspaceId(client: ApiClient, idNameOrPrefix: string): Promise<string> {
  return selectByIdOrName(await client.listWorkspaces(), idNameOrPrefix, "workspace", ["name", "id-prefix"]).id;
}
