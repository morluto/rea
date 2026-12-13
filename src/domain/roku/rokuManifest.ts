import { RokuReportBudget } from "./RokuReportBudget.js";
import type { RokuPackage } from "./rokuPackage.js";

export interface ParsedRokuManifest {
  readonly identity: NonNullable<RokuPackage["identity"]>;
  readonly entries: RokuPackage["manifest_entries"];
  readonly limitations: string[];
}

const nonempty = (value: string | undefined): string | null =>
  value === undefined || value === "" ? null : value;

type BsConst = NonNullable<RokuPackage["identity"]>["bs_const"];

const parseBsConst = (value: string, budget: RokuReportBudget): BsConst => {
  const result: BsConst = [];
  for (const rawPart of value.split(";")) {
    const part = rawPart.trim();
    if (part === "") continue;
    const at = part.indexOf("=");
    const name = (at === -1 ? part : part.slice(0, at)).trim();
    const raw = at === -1 ? "" : part.slice(at + 1).trim();
    const folded = raw.toLowerCase();
    budget.append(result, {
      name: name === "" ? part : name,
      value: folded === "true" ? true : folded === "false" ? false : null,
      raw,
    });
  }
  return result;
};

/**
 * Read the root `manifest` as `key=value` lines. `#` lines are comments.
 * Every entry keeps its original line text in `raw`, in file order; `key`
 * and `value` are trimmed. Identity fields use the first
 * occurrence of each key.
 */
export const parseRokuManifest = (
  text: string,
  budget = new RokuReportBudget(),
  limitations: string[] = [],
): ParsedRokuManifest => {
  const entries: RokuPackage["manifest_entries"] = [];
  const first = new Map<string, { value: string; line: number }>();
  const lines = text.replace(/^﻿/u, "").split(/\r\n|\r|\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    const key = at === -1 ? "" : line.slice(0, at).trim();
    if (key === "") {
      budget.append(
        limitations,
        `Manifest line ${String(index + 1)} is not a key=value pair and was skipped.`,
      );
      continue;
    }
    const value = line.slice(at + 1).trim();
    budget.append(entries, { key, value, raw, line: index + 1 });
    if (first.has(key))
      budget.append(
        limitations,
        `Manifest key ${JSON.stringify(key)} appears more than once; identity uses the first value, line ${String(first.get(key)!.line)}.`,
      );
    else first.set(key, { value, line: index + 1 });
  }
  const major = nonempty(first.get("major_version")?.value);
  const minor = nonempty(first.get("minor_version")?.value);
  const build = nonempty(first.get("build_version")?.value);
  const numeric = (part: string | null) => part !== null && /^\d+$/u.test(part);
  const identity = budget.replace<RokuPackage["identity"]>(null, {
    title: nonempty(first.get("title")?.value),
    major_version: major,
    minor_version: minor,
    build_version: build,
    version:
      numeric(major) && numeric(minor) && numeric(build)
        ? [major, minor, build].join(".")
        : null,
    ui_resolutions: [],
    bs_const: [],
  })!;
  for (const raw of (first.get("ui_resolutions")?.value ?? "").split(",")) {
    const part = raw.trim();
    if (part !== "") budget.append(identity.ui_resolutions, part);
  }
  identity.bs_const = parseBsConst(first.get("bs_const")?.value ?? "", budget);
  return { identity, entries, limitations };
};
