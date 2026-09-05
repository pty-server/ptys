export function parseRequestUrl(rawUrl: string | undefined): URL | undefined {
  try {
    return new URL(rawUrl ?? "/", "http://127.0.0.1");
  } catch {
    return undefined;
  }
}
