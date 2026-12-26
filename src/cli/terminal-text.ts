export function stripControlCharacters(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F-\u009F]/g, "");
}

export function plainLines(value: string): string {
  return value.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, "");
}

export function terminalSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007F-\u009F]/g, (character) => `\\u00${character.charCodeAt(0).toString(16)}`);
}
