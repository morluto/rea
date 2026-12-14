import { X509Certificate } from "node:crypto";
import type { Document, Element } from "@xmldom/xmldom";

import { ellipsisExcerpt } from "../../domain/excerpt.js";
import {
  MACOS_PKG_FORMAT,
  MACOS_PKG_MAX_TOC_FILES,
  MACOS_PKG_MAX_TOC_PATH_BYTES,
  MACOS_PKG_MAX_TOC_XML_NODES,
  macosPkgLimitFailure,
  type MacosPkgParseError,
} from "../../domain/macosPkgFormat.js";
import { decodePaddedBase64 } from "../../domain/paddedBase64.js";
import {
  malformedInput,
  ParseFailureError,
  truncatedInput,
} from "../../domain/parseFailure.js";
import { err, ok, type Result } from "../../domain/result.js";
import { parseXmlDocumentWithinNodeLimit } from "../../domain/xmlDocument.js";
import {
  decodeStrictUtf8,
  decodeUtf8PreservingBomOrNull,
} from "../../domain/strictUtf8.js";
import { childElement, childElements, childText } from "./xmlElements.js";

export interface XarChecksumRecord {
  readonly algorithm: string;
  readonly value: string;
}

export interface XarFileData {
  readonly offset: number;
  readonly length: number;
  readonly size: number;
  readonly encoding: string;
  readonly archivedChecksum: XarChecksumRecord | null;
  readonly extractedChecksum: XarChecksumRecord | null;
}

export interface XarTocFile {
  readonly id: string | null;
  readonly path: string;
  readonly type: string;
  /** Octal `<mode>` as a uint32, or null when absent, malformed or out of range. */
  readonly mode: number | null;
  readonly data: XarFileData | null;
  readonly link: string | null;
}

export type XarEntryDeclaration = {
  readonly kind: "directory" | "symlink" | "file" | "metadata";
  readonly unexposedData: string | undefined;
};

/** Select the entry body from the declared record type before reading heap bytes. */
export const xarEntryBody = (
  file: XarTocFile,
): { readonly storedData: XarFileData } | XarEntryDeclaration => {
  if (file.data !== null && (file.type === "file" || file.type === "hardlink"))
    return { storedData: file.data };

  const kind =
    file.type === "directory"
      ? "directory"
      : file.type === "symlink"
        ? "symlink"
        : file.type === "file"
          ? "file"
          : "metadata";
  const data = file.data;
  return {
    kind,
    unexposedData:
      data === null || data.length === 0
        ? undefined
        : `XAR ${file.type} record ${file.path} declares ${String(data.length)} stored byte(s) at heap offset ${String(data.offset)} that were not exposed as entry contents.`,
  };
};

export interface XarCertificateNames {
  readonly subjectCn: string | null;
  readonly issuerCn: string | null;
}

export interface XarTocSignature {
  readonly kind: "signature" | "x-signature";
  readonly algorithm: string | null;
  readonly certificates: readonly XarCertificateNames[];
}

export interface XarTocRefusal {
  readonly path: string | null;
  readonly error: MacosPkgParseError;
}

/** A heap byte range the TOC declares, relative to the start of the heap. */
export interface XarHeapRange {
  readonly offset: number;
  readonly size: number;
}

export interface XarToc {
  readonly files: readonly XarTocFile[];
  readonly signatures: readonly XarTocSignature[];
  /**
   * Heap ranges other than file data: the TOC checksum, signature blobs and
   * extended attribute data. A record whose extent is unreadable is omitted.
   */
  readonly metadataRanges: readonly XarHeapRange[];
  readonly refusals: readonly XarTocRefusal[];
}

const UINT32_MAX = 0xffffffff;

/** Read `<mode>` octal text once; anything that is not a uint32 stays unknown. */
const parseMode = (text: string | undefined): number | null => {
  const trimmed = text?.trim();
  if (trimmed === undefined || !/^[0-7]+$/u.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 8);
  return value <= UINT32_MAX ? value : null;
};

const nonNegativeInteger = (
  text: string | undefined,
  field: string,
): Result<number, MacosPkgParseError> => {
  if (text === undefined)
    return err(
      malformedInput(MACOS_PKG_FORMAT, `XAR TOC omits <${field}>`, { field }),
    );
  const trimmed = text.trim();
  if (!/^[0-9]+$/u.test(trimmed))
    return err(
      malformedInput(
        MACOS_PKG_FORMAT,
        `XAR TOC <${field}> is not a decimal integer`,
        { field },
      ),
    );
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value))
    return err(
      malformedInput(
        MACOS_PKG_FORMAT,
        `XAR TOC <${field}> is not an exact nonnegative extent`,
        { field },
      ),
    );
  return ok(value);
};

const parseChecksum = (
  parent: Element,
  tag: string,
): XarChecksumRecord | null => {
  const element = childElement(parent, tag);
  if (element === undefined) return null;
  const algorithm = (element.getAttribute("style") ?? "").trim().toLowerCase();
  const value = (element.textContent ?? "").trim().toLowerCase();
  if (algorithm === "" && value === "") return null;
  return { algorithm: algorithm === "" ? "unknown" : algorithm, value };
};

const parseData = (
  file: Element,
): Result<XarFileData | null, MacosPkgParseError> => {
  const data = childElement(file, "data");
  if (data === undefined) return ok(null);
  const offset = nonNegativeInteger(childText(data, "offset"), "offset");
  if (!offset.ok) return offset;
  const length = nonNegativeInteger(childText(data, "length"), "length");
  if (!length.ok) return length;
  const size = nonNegativeInteger(childText(data, "size"), "size");
  if (!size.ok) return size;
  const encoding =
    childElement(data, "encoding")?.getAttribute("style")?.trim() ||
    "application/octet-stream";
  return ok({
    offset: offset.value,
    length: length.value,
    size: size.value,
    encoding,
    archivedChecksum: parseChecksum(data, "archived-checksum"),
    extractedChecksum: parseChecksum(data, "extracted-checksum"),
  });
};

/** Read an `<offset>` and a size field; an unreadable extent stays undeclared. */
const heapRange = (
  element: Element,
  sizeField: "size" | "length",
): XarHeapRange | undefined => {
  const offset = nonNegativeInteger(childText(element, "offset"), "offset");
  const size = nonNegativeInteger(childText(element, sizeField), sizeField);
  return offset.ok && size.ok
    ? { offset: offset.value, size: size.value }
    : undefined;
};

const commonName = (distinguishedName: string): string | null => {
  for (const line of distinguishedName.split(/\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("CN=")) return trimmed.slice(3) || null;
  }
  const match = /(?:^|,)\s*CN\s*=\s*([^,]+)/u.exec(distinguishedName);
  return match?.[1]?.trim() || null;
};

const parseCertificates = (parent: Element): XarCertificateNames[] => {
  const certs: XarCertificateNames[] = [];
  const walk = (node: Element): void => {
    if (node.tagName === "X509Certificate") {
      const text = (node.textContent ?? "").replace(/\s+/gu, "");
      try {
        const cert = new X509Certificate(Buffer.from(text, "base64"));
        certs.push({
          subjectCn: commonName(cert.subject),
          issuerCn: commonName(cert.issuer),
        });
      } catch {
        certs.push({ subjectCn: null, issuerCn: null });
      }
      return;
    }
    for (const child of childElements(node)) walk(child);
  };
  for (const child of childElements(parent)) walk(child);
  return certs;
};

const parseSignature = (
  element: Element | undefined,
  tag: "signature" | "x-signature",
): XarTocSignature | null => {
  if (element === undefined) return null;
  const algorithm = element.getAttribute("style")?.trim() || null;
  return {
    kind: tag,
    algorithm,
    certificates: parseCertificates(element),
  };
};

const unsafeName = (name: string): boolean =>
  name.length === 0 ||
  name === "." ||
  name === ".." ||
  name.includes("\0") ||
  name.includes("/") ||
  name.includes("\\");

const decodeName = (element: Element): string | null => {
  const text = element.textContent ?? "";
  if (element.getAttribute("enctype") !== "base64") return text;
  // xar wraps the encoded text, while the decoded bytes are filename data.
  const bytes = decodePaddedBase64(text.replace(/[ \t\r\n]+/gu, ""));
  return bytes === undefined ? null : decodeUtf8PreservingBomOrNull(bytes);
};

interface WalkState {
  readonly files: XarTocFile[];
  readonly metadataRanges: XarHeapRange[];
  readonly refusals: XarTocRefusal[];
  visitedFiles: number;
  totalPathBytes: number;
}

const walkFiles = (
  parent: Element,
  prefix: string,
  prefixBytes: number,
  state: WalkState,
): Result<void, MacosPkgParseError> => {
  for (const file of childElements(parent, "file")) {
    if (state.visitedFiles >= MACOS_PKG_MAX_TOC_FILES)
      return err(
        macosPkgLimitFailure(
          `XAR TOC declares more than ${String(MACOS_PKG_MAX_TOC_FILES)} files`,
          { name: "macos_pkg_toc_files", maximum: MACOS_PKG_MAX_TOC_FILES },
          "file",
        ),
      );
    state.visitedFiles += 1;
    // Extended attribute data occupies heap bytes even when the file is refused.
    for (const ea of childElements(file, "ea")) {
      const range = heapRange(ea, "length");
      if (range !== undefined) state.metadataRanges.push(range);
    }
    const names = childElements(file, "name").map(decodeName);
    const name = names[0] ?? "";
    let refusal: string | undefined;
    if (names.length === 0) refusal = "XAR TOC <file> omits <name>";
    else if (names.includes(null))
      refusal = "XAR TOC <name> is not valid base64-encoded UTF-8";
    else if (names.some((value) => value !== name))
      refusal = "XAR TOC <file> has conflicting <name> declarations";
    else if (unsafeName(name))
      refusal = `XAR TOC file name is not a single relative path component: ${ellipsisExcerpt(name, 128)}`;
    if (refusal !== undefined) {
      state.refusals.push({
        path: prefix === "" ? null : prefix,
        error: malformedInput(MACOS_PKG_FORMAT, refusal, { field: "name" }),
      });
      continue;
    }
    // Account for repeated parent prefixes before allocating the joined path.
    const nameBytes = Buffer.byteLength(name, "utf8");
    const pathBytes =
      prefixBytes === 0 ? nameBytes : prefixBytes + 1 + nameBytes;
    if (state.totalPathBytes + pathBytes > MACOS_PKG_MAX_TOC_PATH_BYTES)
      return err(
        macosPkgLimitFailure(
          `XAR TOC expanded paths exceed ${String(MACOS_PKG_MAX_TOC_PATH_BYTES)} bytes`,
          {
            name: "macos_pkg_toc_path_bytes",
            maximum: MACOS_PKG_MAX_TOC_PATH_BYTES,
            required: state.totalPathBytes + pathBytes,
          },
          "name",
        ),
      );
    state.totalPathBytes += pathBytes;
    const path = prefix === "" ? name : `${prefix}/${name}`;
    const type = (childText(file, "type") ?? "file").trim() || "file";
    const data = parseData(file);
    if (!data.ok) {
      state.refusals.push({ path, error: data.error });
    } else {
      state.files.push({
        id: file.getAttribute("id") || null,
        path,
        type,
        mode: parseMode(childText(file, "mode")),
        data: data.value,
        link: childText(file, "link") ?? null,
      });
    }
    const nested = walkFiles(file, path, pathBytes, state);
    if (!nested.ok) return nested;
  }
  return ok(undefined);
};

/** Decode zlib-uncompressed TOC XML into file records and signature declarations. */
export const parseXarTocXml = (
  xmlBytes: Buffer,
): Result<XarToc, MacosPkgParseError> => {
  let text: string;
  try {
    text = decodeStrictUtf8(xmlBytes, "strip-signature");
  } catch (cause: unknown) {
    return err(
      malformedInput(MACOS_PKG_FORMAT, "XAR TOC XML is not UTF-8", {
        field: "toc",
        cause,
      }),
    );
  }
  // Count nodes while streaming so ignored elements cannot build an unbounded DOM.
  const document = parseXmlDocumentWithinNodeLimit(text, {
    maximumNodes: MACOS_PKG_MAX_TOC_XML_NODES,
    lineEndings: "preserve",
  });
  if (!document.ok) {
    const failure = document.error;
    if (failure instanceof ParseFailureError && failure.kind === "limit")
      return err(failure);
    return err(
      failure instanceof ParseFailureError
        ? malformedInput(MACOS_PKG_FORMAT, failure.failure.detail, {
            field: "toc",
            cause: failure,
          })
        : macosPkgLimitFailure(
            `XAR TOC XML exceeds ${String(MACOS_PKG_MAX_TOC_XML_NODES)} nodes`,
            {
              name: "macos_pkg_toc_xml_nodes",
              maximum: failure.maximum,
              required: failure.required,
            },
            "toc",
          ),
    );
  }
  return parseXarTocDocument(document.value);
};

const parseXarTocDocument = (
  document: Document,
): Result<XarToc, MacosPkgParseError> => {
  const root = document.documentElement;
  if (root === null || root.tagName !== "xar")
    return err(
      malformedInput(MACOS_PKG_FORMAT, "XAR TOC root is not <xar>", {
        field: "toc",
      }),
    );
  const toc = childElement(root, "toc");
  if (toc === undefined)
    return err(
      malformedInput(MACOS_PKG_FORMAT, "XAR TOC omits <toc>", { field: "toc" }),
    );
  const state: WalkState = {
    files: [],
    metadataRanges: [],
    refusals: [],
    visitedFiles: 0,
    totalPathBytes: 0,
  };
  const walked = walkFiles(toc, "", 0, state);
  if (!walked.ok) return walked;
  const signature = childElement(toc, "signature");
  const xSignature = childElement(toc, "x-signature");
  const signatures = [
    parseSignature(signature, "signature"),
    parseSignature(xSignature, "x-signature"),
  ].filter((record): record is XarTocSignature => record !== null);
  // The TOC checksum and each signature blob are stored at declared heap ranges.
  for (const element of [
    childElement(toc, "checksum"),
    signature,
    xSignature,
  ]) {
    const range =
      element === undefined ? undefined : heapRange(element, "size");
    if (range !== undefined) state.metadataRanges.push(range);
  }
  return ok({
    files: state.files,
    signatures,
    metadataRanges: state.metadataRanges,
    refusals: state.refusals,
  });
};

export const heapRangeRefusal = (
  file: XarTocFile,
  heapLength: number,
): MacosPkgParseError | undefined => {
  const data = file.data;
  if (data === null) return undefined;
  if (
    !Number.isSafeInteger(data.offset) ||
    !Number.isSafeInteger(data.length) ||
    data.offset < 0 ||
    data.length < 0 ||
    data.offset + data.length > heapLength
  )
    return truncatedInput(
      MACOS_PKG_FORMAT,
      `XAR file ${file.path} heap range ${String(data.offset)}+${String(data.length)} exceeds the ${String(heapLength)}-byte heap`,
      { field: "data" },
    );
  return undefined;
};
