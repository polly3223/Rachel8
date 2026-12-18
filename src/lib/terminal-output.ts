const TRAILING_SPACE_RE = /[ \t]+\n/g;
const MULTI_NEWLINE_RE = /\n{3,}/g;

export function cleanTerminalOutput(text: string): string {
  return Bun.stripANSI(text)
    .replaceAll("\r", "")
    .replaceAll("\u0008", "")
    .replaceAll("^D", "")
    .replace(TRAILING_SPACE_RE, "\n")
    .replace(MULTI_NEWLINE_RE, "\n\n")
    .trim();
}

export function outputTail(text: string, lines = 8): string {
  return cleanTerminalOutput(text).split("\n").slice(-lines).join("\n").trim();
}
