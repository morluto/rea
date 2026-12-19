import { isWellFormedXml, opensLikeXml } from "../xmlDocument.js";
import type { NamedFacts } from "./appTaskDraftNamed.js";
import { doctypeHasInternalSubset, XML_POLICY } from "./stateFormats.js";

export const FILE_NOTE_CODES = [
  "by_position",
  "view_state_only",
  "long_text",
  "cut_view",
  "unreadable_view",
  "volatile_lines",
  "generated_reference",
  "read_as_text",
] as const;

export interface FileNote {
  readonly code: (typeof FILE_NOTE_CODES)[number];
  readonly file: string;
  readonly message: string;
  readonly elements?: readonly string[];
  readonly pointers?: readonly string[];
}

const MAX_LISTED = 5;

export const generatedReferenceNotes = (
  file: string,
  pointers: readonly string[],
): FileNote[] =>
  pointers.length === 0
    ? []
    : [
        {
          code: "generated_reference",
          file,
          message:
            "Some array values refer to newly generated record IDs and cannot be checked exactly across runs; review the relationship manually.",
          // sample-cap: example pointers; the file's change lists every pointer
          pointers: pointers.slice(0, MAX_LISTED),
        },
      ];

export interface ChangeShape {
  readonly kind: string;
  readonly complete: boolean | undefined;
  readonly format: string | null;
}

export const fileNotes = (
  file: string,
  change: ChangeShape,
  facts: NamedFacts | undefined,
): FileNote[] => {
  const home = `~/${file}`;
  const notes: FileNote[] = [];
  if (
    change.kind === "unreadable" ||
    change.kind === "format" ||
    (change.kind === "content" && change.format === "binary")
  )
    notes.push({
      code: "unreadable_view",
      file,
      message:
        change.format === "binary"
          ? `REA reads ${home} as binary, so no check can look inside it on its own: give the task one of its readers, the app's own headless command printing what the file holds, and check that reader's view; or save it in a format the app offers that REA reads, such as XML, JSON or text, plain or gzip-compressed, or a zip document, and capture again.`
          : `REA could not read ${home} at one end the same way as at the other, so no check can look inside it; its versions' view_error says why.`,
    });
  else if (change.kind === "content" || change.complete === false)
    notes.push({
      code: "cut_view",
      file,
      message: `REA's view of ${home} holds only part of it, so the change may lie outside what a check can see; check what the views do show, or keep the document smaller.`,
    });
  if (facts === undefined) return notes;
  if (facts.positional > 0 || facts.changes === 0) {
    // sample-cap: example elements; the file's change lists every pointer
    const elements = facts.positionalTags.slice(0, MAX_LISTED);
    notes.push({
      code: "by_position",
      file,
      message:
        facts.changes === 0
          ? `${home} changed only in where its elements sit, which no check names; check a value an attribute names instead.`
          : `${String(facts.positional)} change(s) in ${home} reach their element only by position, so no check names them${elements.length === 0 ? "" : `: ${elements.join(", ")} has no attribute naming it alone among its siblings`}. Their values carry note by_position; check an ancestor's text or a value an attribute names, or give the element a name in the app.`,
      ...(elements.length === 0 ? {} : { elements }),
    });
  }
  if (facts.changes > 0 && facts.noise === facts.changes)
    notes.push({
      code: "view_state_only",
      file,
      message: `Every change in ${home} is view state, a renumbered id, a volatile value or a time the app stamps, not an edit: ${facts.flagged.length === 0 ? "no check is suggested" : "the suggested checks are those, kept so the draft is not empty"}. Save the edit the task is about, then capture again.`,
      ...(facts.flagged.length === 0
        ? {}
        : { pointers: facts.flagged.slice(0, MAX_LISTED) }), // sample-cap: example pointers; the file's change lists every pointer
    });
  if (facts.long.length > 0)
    notes.push({
      code: "long_text",
      file,
      message: `${String(facts.long.length)} value(s) in ${home} exceed the 2,000-character check limit. The draft omits those checks. Use a smaller check where supported.`,
      // sample-cap: example pointers; the note states the full count
      pointers: facts.long.slice(0, MAX_LISTED),
    });
  return notes;
};

const OPENING_CHARS = 2048;

const textOpening = (lines: readonly string[]): string => {
  let opening = "";
  for (const line of lines) {
    opening += `${line}\n`;
    if (opening.length > OPENING_CHARS) break;
  }
  return opening.trimStart();
};

export const textOpensXml = (lines: readonly string[]): boolean =>
  opensLikeXml(textOpening(lines));

export const readAsTextNotes = (
  file: string,
  lines: readonly string[],
): FileNote[] => {
  const opening = textOpening(lines);
  if (!opensLikeXml(opening)) return [];
  const hasSubset = doctypeHasInternalSubset(opening);
  if (!hasSubset && isWellFormedXml(opening, XML_POLICY)) return [];
  const why = hasSubset
    ? "its DOCTYPE has an internal subset, which can declare entities"
    : isWellFormedXml(opening, { doctype: "external" })
      ? "its XML names are not supported by the exported reader"
      : "it is not well-formed XML";
  return [
    {
      code: "read_as_text",
      file,
      message: `~/${file} opens like XML but reads as text, since ${why}, so its checks compare lines, each holding its attributes in the order the app wrote them.`,
    },
  ];
};
