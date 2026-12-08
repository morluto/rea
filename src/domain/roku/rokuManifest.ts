import type { RokuPackage } from "./rokuPackage.js";

export interface ParsedRokuManifest {
  readonly identity: NonNullable<RokuPackage["identity"]>;
  readonly entries: RokuPackage["manifest_entries"];
  readonly limitations: string[];
}

const nonempty = (value: string | undefined): string | null =>
  value === undefined || value === "" ? null : value;

type BsConst = NonNullable<RokuPackage["identity"]>["bs_const"];

const parseBsConst = (value: string): BsConst =>
  value
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      const at = part.indexOf("=");
      const name = (at === -1 ? part : part.slice(0, at)).trim();
      const raw = at === -1 ? "" : part.slice(at + 1).trim();
      const folded = raw.toLowerCase();
      return {
        name: name === "" ? part : name,
        value: folded === "true" ? true : folded === "false" ? false : null,
        raw,
      };
    });

/**
 * Read the root `manifest` as `key=value` lines. `#` lines are comments.
 * Every entry keeps its original line text in `raw`, in file order; `key`
 * and `value` are trimmed. Identity fields use the first
 * occurrence of each key.
 */
export const parseRokuManifest = (text: string): ParsedRokuManifest => {
  const entries: RokuPackage["manifest_entries"] = [];
  const limitations: string[] = [];
  const first = new Map<string, { value: string; line: number }>();
  const lines = text.replace(/^﻿/u, "").split(/\r\n|\r|\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    const key = at === -1 ? "" : line.slice(0, at).trim();
    if (key === "") {
      limitations.push(
        `Manifest line ${String(index + 1)} is not a key=value pair and was skipped.`,
      );
      continue;
    }
    const value = line.slice(at + 1).trim();
    entries.push({ key, value, raw, line: index + 1 });
    if (first.has(key))
      limitations.push(
        `Manifest key ${JSON.stringify(key)} appears more than once; identity uses the first value, line ${String(first.get(key)!.line)}.`,
      );
    else first.set(key, { value, line: index + 1 });
  }
  const major = nonempty(first.get("major_version")?.value);
  const minor = nonempty(first.get("minor_version")?.value);
  const build = nonempty(first.get("build_version")?.value);
  const numeric = (part: string | null) => part !== null && /^\d+$/u.test(part);
  return {
    identity: {
      title: nonempty(first.get("title")?.value),
      major_version: major,
      minor_version: minor,
      build_version: build,
      version:
        numeric(major) && numeric(minor) && numeric(build)
          ? `${major!}.${minor!}.${build!}`
          : null,
      ui_resolutions: (first.get("ui_resolutions")?.value ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== ""),
      bs_const: parseBsConst(first.get("bs_const")?.value ?? ""),
    },
    entries,
    limitations,
  };
};
