export const REPORT_ENDPOINT_PATH = "/v1/events/endpoints";

const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443 };

export function parseEndpointUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (DEFAULT_PORTS[url.protocol] === undefined || url.hostname.length === 0) return undefined;
  return url;
}

export function endpointPort(url: URL): number {
  return url.port.length === 0 ? DEFAULT_PORTS[url.protocol] : Number(url.port);
}
