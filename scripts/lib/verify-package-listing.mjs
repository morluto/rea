export const parseTarListing = (stdout) => {
  const lineEnding = /(^|[^\r])\n/u.test(stdout) ? "\n" : "\r\n";
  return stdout.split(lineEnding).filter((member) => member.length > 0);
};

const metadataCandidates = [
  "package/package.json",
  "package/npm-shrinkwrap.json",
  "package/skills/reverse-engineer-anything/SKILL.md",
  "package/.claude-plugin/plugin.json",
  "package/.codex-plugin/plugin.json",
  "package/.codex-plugin/mcp.json",
  "package/.cursor-plugin/plugin.json",
  "package/mcp.json",
];

export async function extractPackageFiles({
  commands,
  tarball,
  extractionRoot,
  extractPlugin,
  platform = process.platform,
}) {
  const list = async () =>
    parseTarListing((await commands.exec("tar", ["-tf", tarball])).stdout);
  if (extractPlugin && (platform === "linux" || platform === "darwin")) {
    const { stdout, stderr } = await commands.exec("tar", [
      "-xzvf",
      tarball,
      "-C",
      extractionRoot,
    ]);
    if (platform === "linux") return stdout ? parseTarListing(stdout) : list();
    if (stdout || !stderr.endsWith("\n")) return list();
    const records = parseTarListing(stderr);
    if (
      !records.length ||
      !records.every((line) => line.startsWith("x package/"))
    )
      return list();
    return records.map((line) => line.slice(2));
  }
  const members = await list();
  const selected = extractPlugin
    ? []
    : metadataCandidates.filter((path) => members.includes(path));
  if (extractPlugin || selected.length > 0)
    await commands.exec("tar", [
      "-xzf",
      tarball,
      "-C",
      extractionRoot,
      ...selected,
    ]);
  return members;
}
