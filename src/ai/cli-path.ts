const userDirectory = process.env["HOME"] ?? "";

function candidatePaths(overridePath?: string): string[] {
  const configured = overridePath?.trim() || Bun.env["ANTIGRAVITY_CLI_PATH"]?.trim() || "";
  return [
    configured,
    Bun.which("agy") ?? "",
    ...[".local/bin", ".bun/bin"].map((dir) => `${userDirectory}/${dir}/agy`),
    ...["/usr/local/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin"].map(
      (dir) => `${dir}/agy`,
    ),
  ];
}

export async function resolveCliPath(overridePath?: string): Promise<string> {
  for (const path of candidatePaths(overridePath)) {
    if (!path) continue;
    if (await Bun.file(path).exists()) {
      return path;
    }
  }

  throw new Error('Antigravity CLI ("agy") not found in standard locations');
}
