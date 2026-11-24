import { readdir, readFile, readlink } from "node:fs/promises";

const TCP_LISTEN_STATE = "0A";
const MAX_ANCESTRY_DEPTH = 64;
export const SESSION_ID_VARIABLE = "PTYS_SESSION_ID";

export interface ListeningSocket {
  inode: string;
  address: string;
  port: number;
}

export interface ScannedSession {
  id: string;
  pid: number;
}

export interface HostListeners {
  ports: ReadonlySet<number>;
  owned: ReadonlyMap<string, ReadonlyMap<number, readonly string[]>>;
}

export interface ListenerScanner {
  scan(sessions: readonly ScannedSession[]): Promise<HostListeners>;
}

function littleEndianWords(hex: string): string[] {
  const words: string[] = [];
  for (let index = 0; index < hex.length; index += 8) {
    const word = hex.slice(index, index + 8);
    words.push(word.match(/../g)?.reverse().join("") ?? word);
  }
  return words;
}

function ipv4Address(hex: string): string {
  const [word] = littleEndianWords(hex);
  return (word.match(/../g) ?? []).map((octet) => Number.parseInt(octet, 16)).join(".");
}

function ipv6Address(hex: string): string {
  const groups = littleEndianWords(hex).join("").match(/.{4}/g) ?? [];
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
}

export function parseProcNetTcp(content: string, family: 4 | 6): ListeningSocket[] {
  return content.split("\n").slice(1).flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== TCP_LISTEN_STATE) return [];
    const [addressHex, portHex] = fields[1].split(":");
    if (addressHex === undefined || portHex === undefined) return [];
    return [{
      inode: fields[9],
      address: family === 4 ? ipv4Address(addressHex) : ipv6Address(addressHex),
      port: Number.parseInt(portHex, 16),
    }];
  });
}

export function parseParentPid(stat: string): number | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const parent = Number(fields[1]);
  return Number.isInteger(parent) && parent > 0 ? parent : undefined;
}

export function sessionIdFromEnviron(environ: Buffer): string | undefined {
  const prefix = `${SESSION_ID_VARIABLE}=`;
  return environ.toString("utf8").split("\0").find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
}

async function readOptional<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

async function readListeningSockets(): Promise<ListeningSocket[]> {
  const [ipv4, ipv6] = await Promise.all([
    readOptional(() => readFile("/proc/net/tcp", "utf8")),
    readOptional(() => readFile("/proc/net/tcp6", "utf8")),
  ]);
  return [...parseProcNetTcp(ipv4 ?? "", 4), ...parseProcNetTcp(ipv6 ?? "", 6)];
}

async function findSocketOwners(inodes: ReadonlySet<string>): Promise<Map<string, number>> {
  const links = new Map([...inodes].map((inode) => [`socket:[${inode}]`, inode]));
  const owners = new Map<string, number>();
  const pids = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  await Promise.all(pids.map(async (pid) => {
    const fds = await readOptional(() => readdir(`/proc/${pid}/fd`));
    await Promise.all((fds ?? []).map(async (fd) => {
      const link = await readOptional(() => readlink(`/proc/${pid}/fd/${fd}`));
      const inode = link === undefined ? undefined : links.get(link);
      if (inode !== undefined && !owners.has(inode)) owners.set(inode, Number(pid));
    }));
  }));
  return owners;
}

async function sessionOfProcess(pid: number, sessions: readonly ScannedSession[]): Promise<string | undefined> {
  const environ = await readOptional(() => readFile(`/proc/${pid}/environ`));
  const declared = environ === undefined ? undefined : sessionIdFromEnviron(environ);
  const byId = sessions.find((session) => session.id === declared);
  if (byId !== undefined) return byId.id;

  let current: number | undefined = pid;
  for (let depth = 0; current !== undefined && depth < MAX_ANCESTRY_DEPTH; depth += 1) {
    const ancestor: number = current;
    const match = sessions.find((session) => session.pid === ancestor);
    if (match !== undefined) return match.id;
    const stat: string | undefined = await readOptional(() => readFile(`/proc/${ancestor}/stat`, "utf8"));
    current = stat === undefined ? undefined : parseParentPid(stat);
  }
  return undefined;
}

export class ProcListenerScanner implements ListenerScanner {
  private readonly socketSessions = new Map<string, string | undefined>();

  async scan(sessions: readonly ScannedSession[]): Promise<HostListeners> {
    const sockets = await readListeningSockets();
    const listening = new Set(sockets.map((socket) => socket.inode));
    for (const inode of this.socketSessions.keys()) {
      if (!listening.has(inode)) this.socketSessions.delete(inode);
    }

    const unresolved = new Set([...listening].filter((inode) => !this.socketSessions.has(inode)));
    if (unresolved.size > 0) {
      const owners = await findSocketOwners(unresolved);
      for (const inode of unresolved) {
        const pid = owners.get(inode);
        this.socketSessions.set(inode, pid === undefined ? undefined : await sessionOfProcess(pid, sessions));
      }
    }

    const owned = new Map<string, Map<number, string[]>>();
    for (const socket of sockets) {
      const sessionId = this.socketSessions.get(socket.inode);
      if (sessionId === undefined) continue;
      const ports = owned.get(sessionId) ?? new Map<number, string[]>();
      owned.set(sessionId, ports);
      const binds = ports.get(socket.port) ?? [];
      if (!binds.includes(socket.address)) binds.push(socket.address);
      ports.set(socket.port, binds);
    }
    return { ports: new Set(sockets.map((socket) => socket.port)), owned };
  }
}

export function createListenerScanner(): ListenerScanner | undefined {
  return process.platform === "linux" ? new ProcListenerScanner() : undefined;
}
