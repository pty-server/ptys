import { describeTarget, parseEndpoint, sendRequest, type HttpResponse } from "./http.js";

export interface CapabilityResponse {
  status: number;
  body: { error?: unknown; event?: { data?: unknown } } | undefined;
}

function describeTransportError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code === undefined || error.message.includes(code)) return error.message;
  return `${code}: ${error.message}`;
}

function describeResponseError(response: HttpResponse, body: { error?: unknown } | undefined): string {
  const status = response.statusText.length === 0
    ? String(response.status)
    : `${response.status} ${response.statusText}`;
  if (typeof body?.error === "string") return `${status}: ${body.error}`;
  const snippet = response.body.replace(/\s+/g, " ").trim().slice(0, 200);
  return snippet.length === 0 ? status : `${status}: ${snippet}`;
}

export function sessionEventEndpoint(command: string): string {
  const endpoint = process.env.PTYS_EVENT_ENDPOINT;
  if (endpoint === undefined || endpoint.length === 0) {
    throw new Error(`ptys ${command} must run inside a ptys session`);
  }
  return endpoint;
}

export function withPathname(path: string, pathname: string): string {
  const url = new URL(path, "http://capability");
  url.pathname = pathname;
  return `${url.pathname}${url.search}`;
}

export async function postWithSessionCapability(
  endpoint: string,
  label: string,
  body: unknown,
  pathname?: string,
): Promise<CapabilityResponse> {
  const { path, ...target } = parseEndpoint(endpoint);
  let response: HttpResponse;
  try {
    response = await sendRequest(target, pathname === undefined ? path : withPathname(path, pathname), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`${label} to ${describeTarget(target)} failed: ${describeTransportError(error)}`);
  }
  let parsed: CapabilityResponse["body"];
  try {
    parsed = response.body.length === 0 ? undefined : JSON.parse(response.body) as CapabilityResponse["body"];
  } catch {
    parsed = undefined;
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${label} failed: ${describeResponseError(response, parsed)}`);
  }
  return { status: response.status, body: parsed };
}
