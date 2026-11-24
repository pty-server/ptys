import { hostname, networkInterfaces } from "node:os";
import { parseEndpointUrl } from "../../endpoint-url.js";

const MAX_PARTIAL_LINE = 2048;
const TERMINAL_ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const URL_CANDIDATES = /https?:\/\/[^\s"'<>`\x00-\x1f]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/;
const LINE_BREAKS = /\r\n|\r|\n/;

function isLoopbackOrWildcard(host: string): boolean {
  return host === "localhost"
    || host.endsWith(".localhost")
    || host === "0.0.0.0"
    || host === "[::]"
    || host === "[::1]"
    || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function isOwnAddress(host: string): boolean {
  if (host === hostname().toLowerCase()) return true;
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  return Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => address.address === bare));
}

export function isServerHostUrl(url: URL): boolean {
  return isLoopbackOrWildcard(url.hostname) || isOwnAddress(url.hostname);
}

function serverUrlsIn(line: string): URL[] {
  if (!line.includes("://")) return [];
  const text = line.replace(TERMINAL_ESCAPES, "");
  return [...text.matchAll(URL_CANDIDATES)].flatMap(([candidate]) => {
    const url = parseEndpointUrl(candidate.replace(TRAILING_PUNCTUATION, ""));
    return url !== undefined && isServerHostUrl(url) ? [url] : [];
  });
}

export class OutputUrlScanner {
  private partial = "";

  feed(chunk: string): URL[] {
    const lines = (this.partial + chunk).split(LINE_BREAKS);
    this.partial = (lines.pop() ?? "").slice(-MAX_PARTIAL_LINE);
    return lines.flatMap(serverUrlsIn);
  }
}
