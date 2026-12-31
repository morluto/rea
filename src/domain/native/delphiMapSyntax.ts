import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

type DelphiMapSource = {
  readonly module: string;
  readonly source: string;
  readonly section: string;
};

type DelphiMapHeader =
  | {
      readonly kind:
        | "by_name"
        | "by_value"
        | "segments"
        | "segment_summary"
        | "resource-end"
        | "malformed-lines";
    }
  | { readonly kind: "lines"; readonly position: DelphiMapSource }
  | { readonly kind: "entry-point"; readonly address: string | null };

const SOURCE_PREFIX = "Line numbers for";
const SOURCE_SECTION = /\)[ \t]+segment[ \t]+/gu;
const SEGMENT_SUMMARY_HEADER = /^Start[ \t]+Length[ \t]+Name[ \t]+Class$/iu;
const ENTRY_POINT_PREFIX = /^Program entry point at(?:[ \t]+|$)/iu;
const COORDINATE = /^[0-9a-f]+:[0-9a-f]+$/iu;

export const isDelphiMapCoordinate = (value: string): boolean =>
  COORDINATE.test(value);

export const delphiMapLines = (text: string) =>
  text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/gu);

const readSourcePosition = (line: string): DelphiMapSource | undefined => {
  const reference = line.slice(SOURCE_PREFIX.length).replace(/^[ \t]+/u, "");
  const open = reference.indexOf("(");
  if (open < 0) return undefined;
  const module = reference.slice(0, open).trimEnd();
  if (!module) return undefined;

  const sourceAndSection = reference.slice(open + 1);
  let sourceEnd = 0;
  let sectionStart = 0;
  for (const match of sourceAndSection.matchAll(SOURCE_SECTION)) {
    if (match.index === 0) continue;
    sourceEnd = match.index;
    sectionStart = sourceEnd + match[0].length;
  }
  if (sourceEnd === 0 || sectionStart === sourceAndSection.length)
    return undefined;
  return {
    module,
    source: sourceAndSection.slice(0, sourceEnd),
    section: sourceAndSection.slice(sectionStart),
  };
};

export const parseDelphiMapHeader = (
  line: string,
): DelphiMapHeader | undefined => {
  if (/^Address[ \t]+Publics by Name$/u.test(line)) return { kind: "by_name" };
  if (/^Address[ \t]+Publics by Value$/u.test(line))
    return { kind: "by_value" };
  if (/^Detailed map of segments$/iu.test(line)) return { kind: "segments" };
  if (SEGMENT_SUMMARY_HEADER.test(line)) return { kind: "segment_summary" };
  const entryPrefix = ENTRY_POINT_PREFIX.exec(line)?.[0];
  if (entryPrefix !== undefined) {
    const address = line.slice(entryPrefix.length);
    return {
      kind: "entry-point",
      address: isDelphiMapCoordinate(address) ? address : null,
    };
  }
  if (line === "Bound resource files") return { kind: "resource-end" };
  if (/^Line numbers for(?:[ \t]|$)/u.test(line)) {
    const position = readSourcePosition(line);
    return position === undefined
      ? { kind: "malformed-lines" }
      : { kind: "lines", position };
  }
  return undefined;
};

export const hasDelphiMapHeader = (prefix: Uint8Array, fileSize: number) => {
  const lastCompleteByte =
    prefix.length < fileSize
      ? Math.max(prefix.lastIndexOf(0x0a), prefix.lastIndexOf(0x0d)) + 1
      : prefix.length;
  const text = decodeUtf8PreservingBomOrNull(
    prefix.subarray(0, lastCompleteByte),
  );
  if (text === null || text.includes("\0")) return false;
  for (const [raw] of delphiMapLines(text)) {
    const header = parseDelphiMapHeader(raw.trim());
    if (
      header !== undefined &&
      header.kind !== "resource-end" &&
      header.kind !== "malformed-lines" &&
      !(header.kind === "entry-point" && header.address === null)
    )
      return true;
  }
  return false;
};
