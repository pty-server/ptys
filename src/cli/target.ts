import { existsSync } from "node:fs";
import { controlSocketCandidates, DEFAULT_INSTANCE, validateInstanceName } from "../paths.js";
import { CONTROL_SOCKET_SUPPORTED, isTrustedControlSocket } from "../server/control-socket.js";
import { resolveServerBaseUrl } from "./server-address.js";
import { resolveToken } from "./token.js";

export interface ServerTarget {
  baseUrl: string;
  socketPath?: string;
  instance?: string;
  token?: string;
}

export interface TargetOptions {
  server?: string;
  instance?: string;
  token?: string;
  insecure?: boolean;
}

export class MissingServerError extends Error {}

export function resolveTarget(options: TargetOptions): ServerTarget {
  if (options.server !== undefined && options.instance !== undefined) {
    throw new Error("ptys: --instance names a local server and --server names an address; pass only one");
  }

  const environmentServer = process.env.PTYS_SERVER;
  const address = options.instance !== undefined
    ? undefined
    : options.server ?? (environmentServer === undefined || environmentServer.length === 0 ? undefined : environmentServer);

  if (address !== undefined || (options.instance === undefined && !CONTROL_SOCKET_SUPPORTED)) {
    const baseUrl = resolveServerBaseUrl(address, options.insecure);
    const token = resolveToken(options.token);
    return token === undefined ? { baseUrl } : { baseUrl, token };
  }

  const instance = resolveInstance(options.instance);
  const lookup = findControlSocket(instance);
  if (!lookup.found) {
    throw new MissingServerError(
      `ptys: ${describeMissingServer(instance)}, or pass --server for a remote one` +
      (lookup.rejected.length === 0 ? "" : `\nptys: ignored ${describeRejectedSockets(lookup.rejected)}`),
    );
  }
  return { baseUrl: localBaseUrl(instance), socketPath: lookup.socketPath, instance };
}

export type ControlSocketLookup =
  | { found: true; socketPath: string }
  | { found: false; rejected: string[] };

export function findControlSocket(instance: string): ControlSocketLookup {
  const candidates = controlSocketCandidates(instance);
  // Connecting is the whole credential here, so a candidate counts only once it is proven to be this
  // user's own socket in a directory nobody else can write.
  const socketPath = candidates.find((path) => isTrustedControlSocket(path));
  return socketPath === undefined
    ? { found: false, rejected: candidates.filter((path) => existsSync(path)) }
    : { found: true, socketPath };
}

export function describeMissingServer(instance: string): string {
  return `no ptys server for instance ${instance}; start one with \`ptys server start\`` +
    (instance === DEFAULT_INSTANCE ? "" : ` --instance ${instance}`);
}

export function describeRejectedSockets(rejected: string[]): string {
  return `${rejected.join(", ")}: not a socket owned by you inside a private directory`;
}

export function resolveInstance(flagValue?: string): string {
  const value = flagValue ?? process.env.PTYS_INSTANCE;
  const instance = value === undefined || value.length === 0 ? DEFAULT_INSTANCE : value;
  validateInstanceName(instance);
  return instance;
}

function localBaseUrl(instance: string): string {
  return `http://${instance}.ptys.local`;
}
