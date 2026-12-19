import { expect, it } from "vitest";

import { adhocCompletenessTernaryCount } from "../../../scripts/verify/completeness-ternary-guard.mjs";

it.each([
  ['const s = truncated ? "partial" : "complete";', 1],
  ['const s = ok ? "complete" : "partial";', 1],
  ["const s = ok ? 'complete' : 'partial';", 1],
  ["const s = ok ? `complete` : `partial`;", 1],
  ['const s = truncated\n  ? "partial"\n  : "complete";', 1],
  ['const s = ok\n  ? "complete"\n  : "partial";', 1],
  [
    'const s = items.length === 0\n  ? "partial"\n  : omitted > 0\n    ? "partial"\n    : "complete";',
    1,
  ],
  ['const s = ok ? ("complete" as const) : "partial";', 1],
  ['const s = truncated ? "partial" : ("complete" satisfies string);', 1],
  [
    'const s = ok ? ("complete" as const) satisfies CoverageStatus : "partial";',
    1,
  ],
  [
    'const s = truncated ? "partial" : ("complete" as const) satisfies CoverageStatus;',
    1,
  ],
  ['const s = ok ? "partial" : "complete" as const\nconst n = a + b;', 1],
  [
    'const s = ok ? "partial" : "complete" as\n  | "complete"\n  | "partial"\nconst n = a + b;',
    1,
  ],
  ['const s = ok ? ("complete" as keyof\n Keys) : "partial";', 1],
  [
    'const s = ok ? "partial" : "complete" as keyof\n  Keys\nconst n = a + b;',
    1,
  ],
  ['const s = ok ? ("complete" as const).length : "partial";', 0],
  ['const s = ok ? "complete" as const\n && other : "partial";', 0],
  ['const s = ok ? "complete" as const && other : "partial";', 0],
  ['const s = ok ? "partial" : "complete" as const && other;', 0],
  ['const s = ok ? "partial" : "complete" ?? other;', 0],
  ['const s = skipped ? observed.get(`${prefix}:${name}`) : "complete";', 1],
  [
    'const a = x ? "complete" : "partial";\nconst b = y\n  ? "partial"\n  : "complete";',
    2,
  ],
  ['const s = flag ? (): string => "partial" : "complete";', 1],
  [
    'const s = flag ? (a: number): Record<string, unknown> => ({ a }) : "complete";',
    1,
  ],
  ['const s = flag ? (foo) : "complete";', 1],
  ['const s = flag ? (foo) : () => "complete";', 0],
  ['check(options.extends, ok ? "complete" : "partial");', 1],
  ['check(options?.extends, ok ? "complete" : "partial");', 1],
  ['type Status<T> = T extends true ? "complete" : "partial";', 0],
  [
    'type Status<T> = T extends Record<string, unknown> ? "complete" : "partial";',
    0,
  ],
  [
    'type Status<T> = T extends Record<string, Map<string, number>> ? "complete" : "partial";',
    0,
  ],
  [
    'type Status<T> = T extends Map<infer K extends string, unknown> ? "complete" : "partial";',
    0,
  ],
  [
    'type Status<T> = T extends Map<infer K extends Record<string, number>, unknown> ? "complete" : "partial";',
    0,
  ],
  ['function f(status?: "complete") { return status; }', 0],
  ['const obj = x ? { status: "complete" } : {};', 0],
  ['const obj = { status: "complete" };', 0],
  ['const ok = status === "complete";', 0],
  ['// const s = truncated ? "partial" : "complete";', 0],
  ['const s = a ? "partial" : "unknown";', 0],
  ['const s = a ? b : "complete" ? c : d;', 0],
  ["const s = a ? b : `complete` ? c : d;", 0],
  ['const s = a ? "complete" : b ? "complete" : "x";', 2],
  ['const s = a ? b : c ? "complete" : d ? "complete" : e;', 2],
  ['const s = failed ? "partial" : "complete" ? cached : "partial";', 0],
  ['const s = failed ? "partial" : "complete" ? cached : "complete";', 1],
  ['const s = failed ? "partial" : (`complete` ? cached : "partial");', 0],
  ['const s = failed ? "partial" : ("complete" ? cached : "complete");', 1],
  [
    'const s = failed ? "partial" : "complete" as const ? cached : "complete";',
    1,
  ],
  [
    'const s = failed ? "partial" : ("complete" as const ? cached : "complete");',
    1,
  ],
  ['const s = a ? b : ("complete") ? c : "complete";', 1],
  ['const s = a ? b : ("complete") ? c : "partial";', 0],
] as const)(
  "counts ad-hoc completeness ternaries in %j",
  (source, expected) => {
    expect(adhocCompletenessTernaryCount(source)).toBe(expected);
  },
);
