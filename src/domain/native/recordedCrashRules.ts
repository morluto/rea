import type { z } from "zod";

export const RECORDED_CRASH_RULES = {
  "segment-type-matches-identity":
    "Numeric segment type differs from its source identity.",
  "segment-identity-and-header":
    "Invalid original segment identity or header range.",
  "segment-inside-artifact": "Recorded segment exceeds artifact bytes.",
  "load-fits-memory": "Recorded PT_LOAD file size exceeds memory size.",
  "note-identity-and-segment":
    "Invalid original note identity or segment reference.",
  "note-owner-matches-bytes":
    "Note owner display differs from its retained bytes.",
  "note-type-matches-identity":
    "Numeric note type differs from its source identity.",
  "foreign-note-type-numeric":
    "Uninterpreted note owners must retain their numeric type identity.",
  "note-lengths-match-ranges":
    "Raw note lengths differ from their source ranges.",
  "note-inside-segment": "Note source ranges exceed their recorded segment.",
  "padding-inside-note-segment": "Invalid recorded note padding range.",
  "one-interpretation-per-note":
    "Each supported raw note requires exactly one corresponding interpretation.",
  "thread-note-kind": "Thread references a different note kind.",
  "complete-register-set":
    "Each recorded thread requires every supported register exactly once.",
  "register-inside-descriptor": "Register source exceeds its descriptor.",
  "signal-note-kind": "Signal references a different note kind.",
  "signal-meaning-matches-code":
    "Signal union meaning does not match recorded SIGSEGV code.",
  "mapping-ordered": "Debugger mapping end precedes its start.",
  "mapping-permissions-match-flags":
    "Mapping permissions differ from reported flags.",
  "unknown-flags-unknown-permissions":
    "Unreported or unfamiliar map flags require unknown permissions.",
  "note-layout-aligned":
    "Recorded note layout differs from its aligned header/owner/descriptor ranges.",
  "padding-short-zero-tail":
    "Recorded note padding must be a short zero-filled segment tail.",
  "note-ranges-disjoint":
    "Physical recorded note/padding ranges overlap or repeat.",
  "note-ranges-contiguous":
    "Recorded note/padding ranges leave a gap or overlap in their segment.",
  "note-ranges-cover-segment":
    "Recorded note/padding ranges do not completely cover their segment.",
} as const;

export type RecordedCrashRule = keyof typeof RECORDED_CRASH_RULES;

export const recordedCrashIssue = (
  constraint: RecordedCrashRule,
): Omit<z.core.$ZodIssueCustom, "path"> => ({
  code: "custom",
  message: RECORDED_CRASH_RULES[constraint],
  params: { constraint },
});
