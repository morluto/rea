import { isReasonMarker } from "./reason-marker.mjs";
import { tokenize } from "./source-tokens.mjs";

export const adapterTestPattern = /\/([^/]+)(Cli|Mcp)\.test\.ts$/u;
const marker = "distinct-adapter";

/**
 * A feature can have multiple tests with the same basename in different
 * projects. Keep both paths in the baseline so retiring one pair cannot
 * make room for another, even with the same feature name.
 *
 * @param {readonly { path: string, content: string }[]} files
 */
export const unmarkedAdapterTestPairs = (files) => {
  /** @type {Map<string, { cli: string[], mcp: string[] }>} */
  const byName = new Map();
  for (const { path, content } of files) {
    const match = adapterTestPattern.exec(path);
    if (!match?.[1]) continue;
    if (
      content.includes(marker) &&
      tokenize(content).comments.some(({ text }) =>
        isReasonMarker(text, marker),
      )
    )
      continue;

    const [, name, adapter] = match;
    const group = byName.get(name) ?? { cli: [], mcp: [] };
    byName.set(name, group);
    if (adapter === "Cli") group.cli.push(path);
    else group.mcp.push(path);
  }

  /** @type {Map<string, number>} */
  const pairs = new Map();
  for (const { cli, mcp } of byName.values())
    for (const left of cli)
      for (const right of mcp) pairs.set(`${left} + ${right}`, 1);
  return pairs;
};
