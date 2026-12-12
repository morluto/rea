import type { Evidence, EvidenceLocation } from "../domain/evidence.js";
import {
  groupUnknownHistories,
  type EvidenceBundle,
} from "../domain/evidenceBundle.js";
import { boundedList } from "../domain/boundedList.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ResidualUnknown } from "../domain/residualUnknown.js";
import { targetIdentityKey } from "../domain/targetIdentity.js";

/** Result fields listed per record; the bundle keeps every field. */
export const REPORT_RESULT_FIELD_LIMIT = 12;
/** Characters kept from one scalar result value. */
export const REPORT_SCALAR_CHARACTER_LIMIT = 160;

const CONFIDENCE_ORDER = ["observed", "derived", "inferred"] as const;
const CONFIDENCE_HEADINGS: Readonly<
  Record<Evidence["confidence"], { title: string; meaning: string }>
> = {
  observed: {
    title: "Observed",
    meaning: "REA read these facts directly from the target or its recording.",
  },
  derived: {
    title: "Derived",
    meaning: "REA computed these from observed facts.",
  },
  inferred: {
    title: "Inferred",
    meaning:
      "These are interpretations. Check their linked Evidence before relying on them.",
  },
};
const SEVERITY_ORDER: Readonly<Record<ResidualUnknown["severity"], number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** Adapter-owned wording: the CLI names its own commands. */
export interface EvidenceReportPresentation {
  /** The validated bundle's absolute path. */
  readonly bundlePath: string;
  /** The command that produced the report. */
  readonly generatedBy: string;
  /** A command that reads one record in full, with an `<evidence ID>` placeholder. */
  readonly recordCommand: string;
}

/**
 * Render an authenticated Evidence bundle as a Markdown report for people.
 * The report summarizes; the bundle stays the complete record, so every
 * section names the Evidence IDs that hold the full facts. Every string read
 * from the bundle is escaped or fenced, so bundle content cannot add links,
 * HTML or headings to the report.
 */
export const renderEvidenceReportMarkdown = (
  bundle: EvidenceBundle,
  source: EvidenceReportPresentation,
): string => {
  const retained = new Set(
    bundle.records.map(({ evidence_id }) => evidence_id),
  );
  const labels = new Map(
    bundle.records.map((record) => [record.evidence_id, subjectLabel(record)]),
  );
  const latest = latestUnknownRevisions(bundle.unknowns);
  const lines: string[] = [
    "# REA Evidence report",
    "",
    `Generated from ${code(source.bundlePath)} by ${code(source.generatedBy)}. ` +
      "This report is a summary. The bundle is the complete record: use the Evidence IDs below to read any finding in full.",
    "",
    `- Evidence records: ${bundle.records.length.toString()}`,
    `- Questions still open: ${latest.filter(({ status }) => status === "open" || status === "investigating" || status === "blocked").length.toString()} of ${latest.length.toString()}`,
    `- Evidence format revision: ${code(String(bundle.evidence_format))}`,
    "",
  ];
  append(lines, targetSection(bundle, labels));
  append(lines, providerSection(bundle));
  append(lines, confidenceSummary(bundle.records));
  append(lines, questionSections(latest, retained));
  append(
    lines,
    recordSections(bundle.records, retained, source.recordCommand, labels),
  );
  return `${lines.join("\n").trimEnd()}\n`;
};

type SubjectLabel = ReturnType<typeof subjectLabel>;

const targetSection = (
  bundle: EvidenceBundle,
  labels: ReadonlyMap<string, SubjectLabel>,
): string[] => {
  const targets = new Map<string, string>();
  for (const record of bundle.records) {
    const label = labels.get(record.evidence_id)!;
    targets.set(label.key, label.text);
  }
  if (targets.size === 0) return [];
  return [
    "## Targets",
    "",
    ...[...targets.values()].map((text) => `- ${text}`),
    "",
  ];
};

const providerSection = (bundle: EvidenceBundle): string[] => {
  if (bundle.providers.length === 0) return [];
  return [
    "## Analysis providers",
    "",
    ...bundle.providers.map(
      (provider) =>
        `- ${prose(provider.name)} (${code(provider.id)}), version ${provider.version === null ? "unknown" : code(provider.version)}`,
    ),
    "",
  ];
};

const confidenceSummary = (records: readonly Evidence[]): string[] => {
  const lines = [
    "## Findings by confidence",
    "",
    "| Confidence | Records | Meaning |",
    "| --- | ---: | --- |",
  ];
  for (const confidence of CONFIDENCE_ORDER) {
    const heading = CONFIDENCE_HEADINGS[confidence];
    const count = records.filter(
      (record) => record.confidence === confidence,
    ).length;
    lines.push(
      `| ${heading.title} | ${count.toString()} | ${heading.meaning} |`,
    );
  }
  lines.push("");
  return lines;
};

const questionSections = (
  latest: readonly ResidualUnknown[],
  retained: ReadonlySet<string>,
): string[] => {
  if (latest.length === 0) return [];
  const open = latest.filter(
    ({ status }) =>
      status === "open" || status === "investigating" || status === "blocked",
  );
  const contradicted = latest.filter(({ status }) => status === "contradicted");
  const resolved = latest.filter(({ status }) => status === "resolved");
  const lines: string[] = [];
  if (open.length > 0) {
    lines.push(
      "## Open questions",
      "",
      "These questions were recorded as not yet answered by the Evidence.",
      "",
    );
    for (const unknown of open) append(lines, questionEntry(unknown, retained));
  }
  if (contradicted.length > 0) {
    lines.push(
      "## Contradicted questions",
      "",
      "These questions have contradicting Evidence, which does not establish an answer.",
      "",
    );
    for (const unknown of contradicted)
      append(lines, questionEntry(unknown, retained));
  }
  if (resolved.length > 0) {
    lines.push("## Resolved questions", "");
    for (const unknown of resolved)
      append(lines, questionEntry(unknown, retained));
  }
  return lines;
};

const questionEntry = (
  unknown: ResidualUnknown,
  retained: ReadonlySet<string>,
): string[] => {
  const lines = [
    `### ${prose(unknown.question)}`,
    "",
    `- Status: ${prose(unknown.status)}; severity: ${prose(unknown.severity)}; area: ${prose(unknown.domain)}`,
    `- Question ID: ${code(unknown.unknown_id)} (revision ${unknown.revision.toString()})`,
  ];
  if (unknown.supporting_evidence_ids.length > 0)
    lines.push(
      `- Supporting Evidence: ${evidenceLinks(unknown.supporting_evidence_ids, retained)}`,
    );
  if (unknown.contradicting_evidence_ids.length > 0)
    lines.push(
      `- Contradicting Evidence: ${evidenceLinks(unknown.contradicting_evidence_ids, retained)}`,
    );
  if (unknown.resolution !== null) {
    lines.push(
      `- Resolution: ${prose(unknown.resolution.disposition)}. ${prose(unknown.resolution.rationale)}`,
    );
    if (unknown.resolution.evidence_ids.length > 0)
      lines.push(
        `- Resolution Evidence: ${evidenceLinks(unknown.resolution.evidence_ids, retained)}`,
      );
  }
  if (unknown.recommended_probes.length > 0) {
    lines.push("- Suggested next steps:");
    for (const probe of unknown.recommended_probes)
      lines.push(`  - ${code(probe.operation)}: ${prose(probe.rationale)}`);
  }
  lines.push("");
  return lines;
};

const recordSections = (
  records: readonly Evidence[],
  retained: ReadonlySet<string>,
  recordCommand: string,
  labels: ReadonlyMap<string, SubjectLabel>,
): string[] => {
  if (records.length === 0) return [];
  const lines: string[] = [
    "## Evidence records",
    "",
    "To read a record in full, replace `<evidence ID>` in this POSIX-shell command with its Evidence ID:",
    "",
    "```bash",
    recordCommand,
    "```",
    "",
  ];
  for (const confidence of CONFIDENCE_ORDER) {
    const selected = records.filter(
      (record) => record.confidence === confidence,
    );
    if (selected.length === 0) continue;
    const heading = CONFIDENCE_HEADINGS[confidence];
    lines.push(`### ${heading.title}`, "", heading.meaning, "");
    for (const record of selected)
      +append(lines, recordEntry(record, retained, labels));
  }
  return lines;
};

const recordEntry = (
  record: Evidence,
  retained: ReadonlySet<string>,
  labels: ReadonlyMap<string, SubjectLabel>,
): string[] => {
  const lines = [
    `<a id="${record.evidence_id}"></a>`,
    "",
    `#### ${code(record.operation)} on ${labels.get(record.evidence_id)!.text}`,
    "",
    `- Evidence ID: ${code(record.evidence_id)}`,
    `- Provider: ${prose(record.provider.name)}${record.provider.version === null ? "" : ` ${code(record.provider.version)}`}; authority: ${prose(record.authority)}`,
  ];
  if (record.locations.length > 0)
    lines.push(`- Locations: ${record.locations.map(locationText).join(", ")}`);
  if (record.evidence_links.length > 0)
    lines.push(`- Based on: ${evidenceLinks(record.evidence_links, retained)}`);
  if (record.limitations.length > 0) {
    lines.push("- Limitations:");
    for (const limitation of record.limitations)
      lines.push(`  - ${prose(limitation)}`);
  }
  append(lines, resultSummary(record.normalized_result));
  lines.push("");
  return lines;
};

const resultSummary = (result: JsonValue): string[] => {
  if (result === null || typeof result !== "object")
    return [`- Result: ${scalarText(result)}`];
  if (Array.isArray(result))
    return [`- Result: list of ${result.length.toString()} items`];
  const fields = Object.entries(result);
  if (fields.length === 0) return ["- Result: empty object"];
  const shown = boundedList(fields, REPORT_RESULT_FIELD_LIMIT);
  const lines = ["- Result fields:"];
  for (const [name, value] of shown.items)
    lines.push(`  - ${literal(name)}: ${valueShape(value)}`);
  if (shown.omitted > 0)
    lines.push(`  - ${shown.omitted.toString()} more fields in the bundle`);
  return lines;
};

const valueShape = (value: JsonValue): string => {
  if (value === null || typeof value !== "object") return scalarText(value);
  if (Array.isArray(value)) return `list of ${value.length.toString()} items`;
  return `object with ${Object.keys(value).length.toString()} fields`;
};

const scalarText = (value: null | boolean | number | string): string => {
  if (typeof value !== "string") return code(String(value));
  const excerpt = ellipsisExcerpt(value, REPORT_SCALAR_CHARACTER_LIMIT);
  return excerpt === value
    ? stringScalar(value)
    : `${stringScalar(excerpt)} (excerpt of ${value.length.toString()} characters)`;
};

const subjectLabel = (
  record: Evidence,
): { readonly key: string; readonly text: string } => {
  const { subject } = record;
  const identity = subject.identity;
  switch (identity.kind) {
    case "file":
    case "directory": {
      const name = subject.name ?? identity.kind;
      const path = subject.local_path ?? "";
      const facts =
        identity.kind === "file"
          ? [
              code(identity.format),
              ...(identity.architecture === null
                ? []
                : [code(identity.architecture)]),
              ...(identity.selection === null
                ? []
                : [`selection ${code(JSON.stringify(identity.selection))}`]),
            ]
          : ["directory"];
      return {
        // The committed identity names the target; the path is display only
        // but distinguishes copies of one file in the list.
        key: `${targetIdentityKey(identity)}:${path}`,
        text: `${prose(name)} (${facts.join(", ")}, SHA-256 ${code(identity.sha256)}, path ${code(path)})`,
      };
    }
    case "url":
      return {
        key: targetIdentityKey(identity),
        text: `URL ${code(identity.url)}`,
      };
    case "process":
      return {
        key: targetIdentityKey(identity),
        text:
          `process ${identity.pid.toString()} (started ${code(identity.start_time)}` +
          `${identity.executable_sha256 === null ? "" : `, executable SHA-256 ${code(identity.executable_sha256)}`})`,
      };
    case "session":
      return {
        key: targetIdentityKey(identity),
        text: `${prose(identity.session_kind)} session ${code(identity.id)}`,
      };
    case "unknown":
      return {
        key: targetIdentityKey(identity),
        text: `an unidentified target (${prose(identity.reason)})`,
      };
  }
};

const locationText = (location: EvidenceLocation): string => {
  switch (location.kind) {
    case "address":
      return `address ${code(location.address)}`;
    case "address-range":
      return `addresses ${code(location.start)} to ${code(location.end)}`;
    case "artifact-path":
      return `path ${code(location.path)}`;
    case "file-offset":
      return `file offset ${location.offset.toString()}`;
    case "file-offset-range":
      return `file offsets ${location.start.toString()} to ${location.end.toString()}`;
  }
};

const evidenceLinks = (
  ids: readonly string[],
  retained: ReadonlySet<string>,
): string =>
  ids
    .map((id) =>
      retained.has(id)
        ? `[${code(id)}](#${id})`
        : `${code(id)} (not in this bundle)`,
    )
    .join(", ");

/** The latest revision of each question, most severe first. */
export const latestUnknownRevisions = (
  unknowns: readonly ResidualUnknown[],
): ResidualUnknown[] =>
  [...groupUnknownHistories(unknowns).values()]
    .map((history) =>
      history.reduce((latest, revision) =>
        revision.revision > latest.revision ? revision : latest,
      ),
    )
    .sort(
      (left, right) =>
        SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
        (left.unknown_id < right.unknown_id
          ? -1
          : left.unknown_id > right.unknown_id
            ? 1
            : 0),
    );

/** Fence text as one inline code span; line breaks become spaces. */
const code = (text: string): string => {
  const flat = text.replace(/[\r\n]+/gu, " ");
  let longestRun = 0;
  for (const [run] of flat.matchAll(/`+/gu))
    longestRun = Math.max(longestRun, run.length);
  const fence = "`".repeat(longestRun + 1);
  const padded =
    flat.startsWith("`") || flat.endsWith("`") ? ` ${flat} ` : flat;
  return `${fence}${padded === "" ? " " : padded}${fence}`;
};

/**
 * A code span drops one space from each end and shows line breaks as spaces,
 * so these strings would render like other strings. Quote them as JSON; a
 * leading quote is quoted too, so a quoted rendering is never ambiguous.
 */
const LOSSY_IN_CODE_SPAN = /^$|^\s|\s$|[\r\n]|^"/u;

/** Words that a non-string scalar renders as. */
const NON_STRING_SCALAR =
  /^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/u;

/** A bundle string, such as a result field name, that renders as itself. */
const literal = (text: string): string =>
  code(LOSSY_IN_CODE_SPAN.test(text) ? JSON.stringify(text) : text);

/** A string scalar, kept distinct from the number, boolean or null it spells. */
const stringScalar = (text: string): string =>
  NON_STRING_SCALAR.test(text) ? code(JSON.stringify(text)) : literal(text);

/**
 * Words a GFM viewer would turn into links: URLs, `www.` hosts and email
 * addresses. Escaping does not stop GitHub's email autolinks, so these words
 * are fenced as code spans, which no viewer links.
 */
const AUTOLINK_WORD = /@|:\/\/|www\./iu;

/** Escape untrusted prose so it renders as plain text on one line. */
const prose = (text: string): string => {
  const escaped = text
    .replace(/[\r\n]+/gu, " ")
    .split(/(\s+)/u)
    .map((word) =>
      AUTOLINK_WORD.test(word)
        ? code(word)
        : word.replace(
            /[\\`*_{}[\]<>()#+!|~&]/gu,
            (character) => `\\${character}`,
          ),
    )
    .join("");
  return /^(?:[-=]|\d+[.)])/u.test(escaped) ? `\\${escaped}` : escaped;
};

/** Append without spreading, so a large bundle cannot exceed argument limits. */
const append = (lines: string[], items: readonly string[]): void => {
  for (const item of items) lines.push(item);
};
