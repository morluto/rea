import { isPrintableAsciiByte } from "../../domain/printableAscii.js";
import { systemCodeFromError } from "../../kernel/reportedSystemCode.js";
import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { inflateRaw } from "node:zlib";

import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
} from "../../resources/index.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import {
  KERNEL_BUILD_CONFIG_CODECS,
  KERNEL_BUILD_CONFIG_NUMBER,
  type InspectKernelBuildConfigInput,
  type KernelBuildConfig,
  type KernelBuildConfigEntry,
} from "../../domain/native/kernelBuildConfig.js";
import {
  hasTruncatedGzipMagic,
  kernelCompressionCodecAt,
} from "./KernelCompressionCodec.js";
import { hasElfMagic, BinaryReader } from "../../domain/binaryContainer.js";
import {
  GZIP_TRAILER_BYTES,
  gzipHeaderEnd,
  gzipTrailerMatches,
} from "../../domain/compression/gzipMember.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import {
  bufferByteSource,
  readByteSourceSlice,
  type ByteSource,
} from "../../domain/byteSource.js";

interface ByteSpan {
  readonly size: number;
  readonly readRange: (offset: number, length: number) => Promise<Buffer>;
}

const sourceSpan = (source: ByteSource): ByteSpan => ({
  size: source.size,
  readRange: async (offset, length) => {
    if (offset < 0 || length <= 0 || offset >= source.size)
      return Buffer.alloc(0);
    const clamped = Math.min(length, source.size - offset);
    const bytes = await readByteSourceSlice(source, offset, clamped);
    if (bytes.length !== clamped)
      throw new ArtifactReaderFailure(
        "integrity",
        "Kernel image ended before the admitted file range.",
        { integrityCheck: "read-coverage" },
      );
    return bytes;
  },
});

type Report = KernelBuildConfig;
type Entry = KernelBuildConfigEntry;
type Space = "file" | "inflated_payload";
type Located = { space: Space; offset: number; bytes: number };
type Reason = NonNullable<Report["config"]["reason"]>;
type KernelBuildConfigBudgetKnob =
  | "max_entries"
  | "max_config_bytes"
  | "max_payload_bytes"
  | "compressed_candidate_bytes";

const IKCFG_ST = Buffer.from("IKCFG_ST");
const IKCFG_ED = Buffer.from("IKCFG_ED");
const BANNER_PREFIX = Buffer.from("Linux version ");
const BANNER_TEXT_BYTES = 512;
const MAX_CONFIG_CANDIDATES = 16;
const CONFIG_SEARCH_BUDGET_FACTOR = 4;
const TURN_STRIDE = 0x100000;
const UNTRUSTED = "target-derived-untrusted" as const;

const yieldTurn = async (signal: AbortSignal | undefined): Promise<void> => {
  await nextTurn();
  assertArtifactReadActive(signal);
};

const markerScanner = (
  span: ByteSpan,
  needle: Buffer,
  signal: AbortSignal | undefined,
) => {
  let offset = 0;
  let bytes = Buffer.alloc(0) as Buffer;
  return {
    async find(from: number): Promise<number> {
      for (let start = from; start < span.size;) {
        if (
          start < offset ||
          start >= offset + bytes.length - needle.length + 1
        ) {
          offset = start;
          bytes = await span.readRange(start, TURN_STRIDE + needle.length - 1);
        }
        const hit = bytes.indexOf(needle, start - offset);
        if (hit >= 0) return offset + hit;
        const end = offset + bytes.length;
        if (end >= span.size) return -1;
        start = end - needle.length + 1;
        await yieldTurn(signal);
      }
      return -1;
    },
    probe(start: number, length: number): Promise<Buffer> {
      const end = Math.min(span.size, start + length);
      return start >= offset && end <= offset + bytes.length
        ? Promise.resolve(bytes.subarray(start - offset, end - offset))
        : span.readRange(start, length);
    },
  };
};

const sha256 = async (
  bytes: Buffer,
  signal: AbortSignal | undefined,
): Promise<string> => {
  const hash = createHash("sha256");
  for (let start = 0; start < bytes.length; start += TURN_STRIDE) {
    if (start > 0) await yieldTurn(signal);
    hash.update(bytes.subarray(start, start + TURN_STRIDE));
  }
  return hash.digest("hex");
};

export class KernelBuildConfigBudgetFailure extends ParseFailureError<"limit"> {
  declare readonly failure: ParseFailureError<"limit">["failure"] & {
    readonly limit: { readonly name: KernelBuildConfigBudgetKnob };
  };

  constructor(knob: KernelBuildConfigBudgetKnob, maximum: number) {
    super({
      kind: "limit",
      format: "kernel-build-config",
      detail: `Kernel build config exceeds ${knob} (${String(maximum)}).`,
      limit: { name: knob, maximum },
    });
  }
}

const budget = (knob: KernelBuildConfigBudgetKnob, limit: number): never => {
  throw new KernelBuildConfigBudgetFailure(knob, limit);
};

const codecAt = (bytes: Buffer, offset: number) =>
  kernelCompressionCodecAt(bytes, offset, KERNEL_BUILD_CONFIG_CODECS);

const located = (space: Space, offset: number, bytes: number): Located => ({
  space,
  offset,
  bytes,
});

type GzipMember =
  | { readonly kind: "member"; readonly output: Buffer; readonly end: number }
  | {
      readonly kind: "corrupt";
      readonly end: number;
      readonly inflated: number;
    }
  | { readonly kind: "truncated"; readonly spent: number }
  | { readonly kind: "invalid"; readonly spent: number }
  | { readonly kind: "limit" };

interface Inflated {
  readonly buffer: Buffer;
  readonly engine: { readonly bytesWritten: number };
}

const inflateBounded = (
  input: Buffer,
  maxOutputLength: number,
): Promise<Inflated> =>
  new Promise((resolve, reject) => {
    inflateRaw(input, { maxOutputLength, info: true }, (error, result) => {
      if (error === null) resolve(result as unknown as Inflated);
      else reject(error);
    });
  });

const inflateGzipMember = async (
  bytes: Buffer,
  start: number,
  maxOutput: number,
  signal: AbortSignal | undefined,
): Promise<GzipMember> => {
  const reader = new BinaryReader(bytes, true, "gzip");
  const body = gzipHeaderEnd(reader, start);
  if (body === null) return { kind: "truncated", spent: 0 };
  if (body === "invalid") return { kind: "invalid", spent: 0 };
  let output: Buffer;
  let consumed: number;
  try {
    const inflated = await inflateBounded(bytes.subarray(body), maxOutput);
    output = inflated.buffer;
    consumed = inflated.engine.bytesWritten;
  } catch (error) {
    assertArtifactReadActive(signal);
    const code = systemCodeFromError(error);
    if (code === "ERR_BUFFER_TOO_LARGE") return { kind: "limit" };
    return code === "Z_BUF_ERROR"
      ? { kind: "truncated", spent: maxOutput }
      : { kind: "invalid", spent: maxOutput };
  }
  assertArtifactReadActive(signal);
  const trailer = body + consumed;
  const end = trailer + GZIP_TRAILER_BYTES;
  if (end > bytes.length) return { kind: "truncated", spent: output.length };
  return gzipTrailerMatches(reader, trailer, output)
    ? { kind: "member", output, end }
    : { kind: "corrupt", end, inflated: output.length };
};

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

const decodeText = async (
  bytes: Buffer,
  signal: AbortSignal | undefined,
): Promise<string | null> => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "strip-signature");
  } catch {
    return null;
  }
  for (let start = 0; start < text.length; start += TURN_STRIDE) {
    if (start > 0) await yieldTurn(signal);
    if (CONTROL.test(text.slice(start, start + TURN_STRIDE))) return null;
  }
  return text;
};

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

const unquote = async (
  raw: string,
  signal: AbortSignal | undefined,
): Promise<string | null> => {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  const end = raw.length - 1;
  let escaped = false;
  let turnAt = TURN_STRIDE;
  for (let index = 1; index < end; index += 1) {
    if (index >= turnAt) {
      turnAt = index + TURN_STRIDE;
      await yieldTurn(signal);
    }
    const char = raw.charCodeAt(index);
    if (char === QUOTE || char === 0x0d) return null;
    if (char !== BACKSLASH) continue;
    const next = raw.charCodeAt(index + 1);
    if (index + 1 >= end || (next !== QUOTE && next !== BACKSLASH)) return null;
    escaped = true;
    index += 1;
  }
  const body = raw.slice(1, end);
  return escaped ? body.replace(/\\(["\\])/gu, "$1") : body;
};

const classifyValue = async (
  raw: string,
  signal: AbortSignal | undefined,
): Promise<{ kind: Entry["kind"]; value: string } | null> => {
  if (raw === "y" || raw === "m") return { kind: raw, value: raw };
  if (raw === "") return { kind: "empty", value: raw };
  if (KERNEL_BUILD_CONFIG_NUMBER.test(raw))
    return { kind: "number", value: raw };
  const text = await unquote(raw, signal);
  return text === null ? null : { kind: "string", value: text };
};

const validConfigName = async (
  name: string,
  signal: AbortSignal | undefined,
): Promise<boolean> => {
  if (!name.startsWith("CONFIG_") || name.length === 7) return false;
  for (let start = 7; start < name.length; start += TURN_STRIDE) {
    if (start > 7) await yieldTurn(signal);
    if (!/^[A-Za-z0-9_]+$/u.test(name.slice(start, start + TURN_STRIDE)))
      return false;
  }
  return true;
};

/**
 * Strict `.config` grammar: every non-blank line is a comment, a
 * `# CONFIG_X is not set` line, or `CONFIG_X=value`. Anything else rejects the
 * whole candidate so ordinary marker strings never read as a config. Lines
 * are scanned one at a time, so no per-line array is built ahead of the
 * max_entries check.
 */
const parseConfigText = async (
  bytes: Buffer,
  maxEntries: number,
  signal: AbortSignal | undefined,
): Promise<readonly Entry[] | null> => {
  const text = await decodeText(bytes, signal);
  if (text === null || text.length === 0) return null;
  const entries: Entry[] = [];
  const push = (entry: Entry): void => {
    if (entries.length >= maxEntries) budget("max_entries", maxEntries);
    entries.push(entry);
  };
  let lines = 0;
  let turnAt = TURN_STRIDE;
  for (let start = 0; start < text.length;) {
    if ((lines++ & 0x3ff) === 0) assertArtifactReadActive(signal);
    if (start >= turnAt) {
      turnAt = start + TURN_STRIDE;
      await yieldTurn(signal);
    }
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(
      start,
      end > start && text.charCodeAt(end - 1) === 0x0d ? end - 1 : end,
    );
    start = end + 1;
    if (/^[ \t]*$/u.test(line)) continue;
    if (line.startsWith("#")) {
      if (line.startsWith("# CONFIG_") && line.endsWith(" is not set")) {
        const name = line.slice(2, -11);
        if (await validConfigName(name, signal))
          push({ name, kind: "not_set", value: null, trust: UNTRUSTED });
      }
      continue;
    }
    const separator = line.indexOf("=");
    if (separator < 0) return null;
    const name = line.slice(0, separator);
    if (!(await validConfigName(name, signal))) return null;
    const value = await classifyValue(line.slice(separator + 1), signal);
    if (value === null) return null;
    push({ name, kind: value.kind, value: value.value, trust: UNTRUSTED });
  }
  return entries.length === 0 ? null : entries;
};

interface ConfigBlob {
  readonly marker: number;
  readonly gzipStart: number;
  readonly memberBytes: number;
}

interface AcceptedConfig extends ConfigBlob {
  readonly kind: "present";
  readonly entries: readonly Entry[];
  readonly sha256: string;
}

interface MalformedConfig extends ConfigBlob {
  readonly kind: "malformed";
  readonly reason: "config_gzip_invalid" | "config_text_invalid";
}

const findConfig = async (
  span: ByteSpan,
  maxOutput: number,
  maxEntries: number,
  signal: AbortSignal | undefined,
): Promise<
  AcceptedConfig | MalformedConfig | "absent" | "truncated" | "exhausted"
> => {
  let from = 0;
  let truncated = false;
  let malformed: MalformedConfig | null = null;
  let candidates = 0;
  let remaining = maxOutput * CONFIG_SEARCH_BUDGET_FACTOR;
  let oversized = false;
  let compressedLimit: number | undefined;
  const openingMarkers = markerScanner(span, IKCFG_ST, signal);
  const closingMarkers = markerScanner(span, IKCFG_ED, signal);
  let closing: number | null = null;
  let turnAt = TURN_STRIDE;
  for (;;) {
    assertArtifactReadActive(signal);
    const marker = await openingMarkers.find(from);
    if (marker < 0) break;
    if (marker >= turnAt) {
      turnAt = marker + TURN_STRIDE;
      await yieldTurn(signal);
    }
    from = marker + 1;
    const gzipAt = marker + IKCFG_ST.length;
    const magicProbe = await openingMarkers.probe(gzipAt, 16);
    if (codecAt(magicProbe, 0) !== "gzip") {
      if (
        gzipAt + magicProbe.length === span.size &&
        hasTruncatedGzipMagic(magicProbe)
      ) {
        truncated = true;
        break;
      }
      continue;
    }
    if (closing === null || (closing >= 0 && closing < gzipAt))
      closing = await closingMarkers.find(gzipAt);
    if (closing < 0 && truncated) break;
    if (candidates >= MAX_CONFIG_CANDIDATES || remaining === 0)
      return "exhausted";
    candidates += 1;
    const limit = Math.min(maxOutput, remaining);
    const maxCandidateBytes = Math.max(limit * 2 + 65536, TURN_STRIDE);
    const candidateLen = Math.min(span.size - gzipAt, maxCandidateBytes);
    const candidateBytes = await span.readRange(gzipAt, candidateLen);
    const member = await inflateGzipMember(candidateBytes, 0, limit, signal);
    if (member.kind === "limit") {
      if (closing < 0) {
        truncated = true;
        break;
      }
      if (limit < maxOutput) return "exhausted";
      oversized = true;
      remaining -= limit;
      continue;
    }
    if (member.kind === "member") remaining -= member.output.length;
    if (member.kind === "corrupt") remaining -= member.inflated;
    if (member.kind === "truncated" || member.kind === "invalid") {
      remaining -= member.spent;
      if (
        member.kind === "truncated" &&
        candidateLen < span.size - gzipAt &&
        (closing < 0 || closing >= gzipAt + candidateLen)
      ) {
        if (closing < 0) {
          truncated = true;
          break;
        }
        compressedLimit ??= maxCandidateBytes;
        continue;
      }
      if (closing < 0) {
        if (member.kind === "truncated") truncated = true;
        continue;
      }
      malformed ??= {
        kind: "malformed",
        marker,
        gzipStart: gzipAt,
        memberBytes: closing - gzipAt,
        reason: "config_gzip_invalid",
      };
      continue;
    }
    const afterEnd = gzipAt + member.end;
    const trailerMarker =
      member.end + IKCFG_ED.length <= candidateBytes.length
        ? candidateBytes.subarray(member.end, member.end + IKCFG_ED.length)
        : await span.readRange(afterEnd, IKCFG_ED.length);
    if (!trailerMarker.equals(IKCFG_ED)) {
      if (
        trailerMarker.length < IKCFG_ED.length &&
        IKCFG_ED.subarray(0, trailerMarker.length).equals(trailerMarker)
      )
        truncated = true;
      continue;
    }
    const blob = {
      marker,
      gzipStart: gzipAt,
      memberBytes: member.end,
    };
    const entries =
      member.kind === "member"
        ? await parseConfigText(member.output, maxEntries, signal)
        : null;
    if (member.kind === "member" && entries !== null)
      return {
        kind: "present",
        ...blob,
        entries,
        sha256: await sha256(member.output, signal),
      };
    malformed ??= {
      kind: "malformed",
      ...blob,
      reason:
        member.kind === "corrupt"
          ? "config_gzip_invalid"
          : "config_text_invalid",
    };
  }
  if (compressedLimit !== undefined)
    budget("compressed_candidate_bytes", compressedLimit);
  if (oversized) budget("max_config_bytes", maxOutput);
  return malformed ?? (truncated ? "truncated" : "absent");
};

const parseBannerText = (
  text: string,
): {
  version: string;
  builder: string | null;
  compiler: string | null;
} | null => {
  let rest = text.slice(BANNER_PREFIX.length);
  const version = /^[0-9][0-9A-Za-z.+_~-]*/u.exec(rest)?.[0];
  if (version === undefined) return null;
  rest = rest.slice(version.length);
  let builder: string | null = null;
  let compiler: string | null = null;
  if (rest.startsWith(" (")) {
    const close = rest.indexOf(")");
    if (close >= 2) {
      builder = rest.slice(2, close) || null;
      rest = rest.slice(close + 1);
    }
  }
  if (rest.startsWith(" (")) {
    const marked = rest.lastIndexOf(") #");
    if (marked > 2) compiler = rest.slice(2, marked);
    else if (rest.endsWith(")") && rest.length > 3)
      compiler = rest.slice(2, -1);
  }
  return { version, builder, compiler };
};

const absentBanner = (status: "absent" | "unknown"): Report["banner"] => ({
  status,
  text: null,
  version: null,
  builder: null,
  compiler: null,
  location: null,
  trust: UNTRUSTED,
});

const kbuildPlaceholderPrefix = (text: string): string | null => {
  const marked = text.lastIndexOf(") #");
  if (marked < 0) return null;
  return text.startsWith(" ", marked + 3) || text.endsWith(" ")
    ? text.slice(0, marked + 3)
    : null;
};

const bannerInRun = (
  run: Buffer,
  runStart: number,
): {
  readonly hit: number;
  readonly text: string;
  readonly parsed: NonNullable<ReturnType<typeof parseBannerText>>;
} | null => {
  for (
    let hit = run.indexOf(BANNER_PREFIX, 0);
    hit >= 0;
    hit = run.indexOf(BANNER_PREFIX, hit + 1)
  ) {
    const first = run[hit + BANNER_PREFIX.length] ?? 0;
    if (first < 0x30 || first > 0x39) continue;
    const text = run.toString("latin1", hit);
    const parsed = parseBannerText(text);
    if (parsed !== null) return { hit: runStart + hit, text, parsed };
  }
  return null;
};

const BANNER_SCAN_CHUNK_BYTES = 65536;

const findBanner = async (
  span: ByteSpan,
  space: Space,
  signal: AbortSignal | undefined,
): Promise<Report["banner"]> => {
  let from = 0;
  const markers = markerScanner(span, BANNER_PREFIX, signal);
  let turnAt = TURN_STRIDE;
  let placeholder: {
    readonly banner: Report["banner"];
    readonly prefix: string;
  } | null = null;
  for (;;) {
    assertArtifactReadActive(signal);
    const at = await markers.find(from);
    if (at < 0) return placeholder?.banner ?? absentBanner("absent");
    let end = at + BANNER_PREFIX.length;
    let terminatorByte: number | undefined;
    while (end < span.size) {
      const chunkLen = Math.min(BANNER_SCAN_CHUNK_BYTES, span.size - end);
      const chunk = await markers.probe(end, chunkLen);
      let stopped = false;
      for (let i = 0; i < chunk.length; i += 1) {
        const byte = chunk[i] ?? 0;
        if (!isPrintableAsciiByte(byte)) {
          end += i;
          terminatorByte = byte;
          stopped = true;
          break;
        }
      }
      if (stopped) break;
      end += chunk.length;
      if (end >= turnAt) {
        turnAt = end + TURN_STRIDE;
        await yieldTurn(signal);
      }
    }
    if (end >= turnAt) {
      turnAt = end + TURN_STRIDE;
      await yieldTurn(signal);
    }
    from = end + 1;
    if (end >= span.size || (terminatorByte !== 0 && terminatorByte !== 0x0a))
      continue;
    const runStart = Math.max(at, end - BANNER_TEXT_BYTES);
    const run = await span.readRange(runStart, end - runStart);
    const found = bannerInRun(run, runStart);
    if (found === null) continue;
    const banner: Report["banner"] = {
      status: "present",
      text: found.text,
      version: found.parsed.version,
      builder: found.parsed.builder,
      compiler: found.parsed.compiler,
      location: located(space, found.hit, end - found.hit),
      trust: UNTRUSTED,
    };
    const prefix = kbuildPlaceholderPrefix(found.text);
    if (placeholder === null) {
      if (prefix === null) return banner;
      placeholder = { banner, prefix };
    } else if (prefix === null && found.text.startsWith(placeholder.prefix))
      return banner;
  }
};

const baseLimitations = (): string[] => [
  "This workflow does not execute the image or boot the kernel.",
  "Banner text and configuration values are target-derived and untrusted.",
  "A config is accepted only when IKCFG_ST is immediately followed by a gzip member that inflates to config text and is immediately followed by IKCFG_ED. An IKCFG_ST string without gzip magic is not a config. A framed member that does not decode, fails its trailer check, or fails the config grammar is malformed, not absent.",
  "An absent banner or config describes only the bytes that were searched; a kernel built without CONFIG_IKCONFIG carries no embedded config.",
  "Only a gzip payload inside an x86 bzImage setup header is inflated. Other codecs are named and left compressed.",
];

const emptyConfig = (
  input: InspectKernelBuildConfigInput,
  status: Report["config"]["status"],
  reason: Reason | null,
): Report["config"] => ({
  status,
  reason,
  marker: null,
  end_marker: null,
  gzip: null,
  sha256: null,
  option_count: 0,
  matched_count: 0,
  offset: input.offset,
  limit: input.limit,
  name: input.name ?? null,
  entries: [],
});

const blobRanges = (
  blob: ConfigBlob,
  space: Space,
): Pick<Report["config"], "marker" | "gzip" | "end_marker"> => ({
  marker: located(space, blob.marker, IKCFG_ST.length),
  gzip: located(space, blob.gzipStart, blob.memberBytes),
  end_marker: located(
    space,
    blob.gzipStart + blob.memberBytes,
    IKCFG_ED.length,
  ),
});

/**
 * A standalone copy of `value`. Names and values are slices of the decoded
 * config text, and a V8 slice keeps that whole text alive, so a page must not
 * hand them out directly.
 */
const detached = (value: string): string =>
  Buffer.from(value, "utf8").toString("utf8");

const acceptedConfig = (
  found: AcceptedConfig,
  input: InspectKernelBuildConfigInput,
  space: Space,
): Report["config"] => {
  const matched =
    input.name === undefined
      ? found.entries
      : found.entries.filter((entry) => entry.name === input.name);
  return {
    status: "present",
    reason: null,
    ...blobRanges(found, space),
    sha256: found.sha256,
    option_count: found.entries.length,
    matched_count: matched.length,
    offset: input.offset,
    limit: input.limit,
    name: input.name ?? null,
    entries: matched
      .slice(input.offset, input.offset + input.limit)
      .map((entry) => ({
        ...entry,
        name: detached(entry.name),
        value: entry.value === null ? null : detached(entry.value),
      })),
  };
};

interface SearchSpace {
  readonly span: ByteSpan;
  readonly space: Space;
  readonly payload: Report["payload"];
  readonly extraLimitations: readonly string[];
}

const reportFromSearch = async (
  artifact: Report["artifact"],
  format: Report["format"],
  input: InspectKernelBuildConfigInput,
  search: SearchSpace,
  signal: AbortSignal | undefined,
): Promise<Report> => {
  const found = await findConfig(
    search.span,
    input.max_config_bytes,
    input.max_entries,
    signal,
  );
  const config =
    found === "truncated"
      ? emptyConfig(input, "incomplete", "config_gzip_truncated")
      : found === "exhausted"
        ? emptyConfig(input, "incomplete", "config_search_exhausted")
        : found === "absent"
          ? emptyConfig(input, "absent", null)
          : found.kind === "malformed"
            ? {
                ...emptyConfig(input, "malformed", found.reason),
                ...blobRanges(found, search.space),
              }
            : acceptedConfig(found, input, search.space);
  const banner = await findBanner(search.span, search.space, signal);
  return {
    artifact,
    format,
    payload: search.payload,
    next_probe: null,
    banner,
    config,
    coverage: {
      status:
        found === "absent" || config.status === "present"
          ? "complete"
          : found === "truncated" || found === "exhausted"
            ? "partial"
            : "unknown",
      examined_bytes: search.span.size,
      examined_entries: config.option_count,
    },
    limitations: [
      ...baseLimitations(),
      ...search.extraLimitations,
      ...(found === "truncated"
        ? [
            "An IKCFG_ST gzip candidate has incomplete framing in the searched bytes.",
          ]
        : []),
      ...(found === "exhausted"
        ? [
            `The config search stopped after ${String(MAX_CONFIG_CANDIDATES)} IKCFG_ST gzip candidates or ${String(CONFIG_SEARCH_BUDGET_FACTOR)} times max_config_bytes of inflated output without accepting a config. Candidates after that point were not inflated, so the config is incomplete and is not reported as absent.`,
          ]
        : []),
      ...(config.status === "malformed"
        ? [
            config.reason === "config_gzip_invalid"
              ? "An IKCFG_ST gzip member framed by IKCFG_ED does not decode or fails its CRC-32 or ISIZE check. The embedded config is unreadable and is not reported as absent."
              : "An IKCFG_ST gzip member framed by IKCFG_ED inflates to text that is not a .config. The embedded config is unreadable and is not reported as absent.",
          ]
        : []),
    ],
  };
};

interface BzImagePayload {
  readonly offset: number;
  readonly bytes: number;
}

const BZIMAGE_SETUP_SIGNATURE = Buffer.from("HdrS", "latin1");
const BZIMAGE_SETUP_SIGNATURE_OFFSET = 0x202;

const truncatedSetupSignatureBytes = (prefix: Buffer): number | null => {
  if (
    prefix.length <= BZIMAGE_SETUP_SIGNATURE_OFFSET ||
    prefix.length >=
      BZIMAGE_SETUP_SIGNATURE_OFFSET + BZIMAGE_SETUP_SIGNATURE.length
  )
    return null;
  const available = prefix.length - BZIMAGE_SETUP_SIGNATURE_OFFSET;
  return BZIMAGE_SETUP_SIGNATURE.subarray(0, available).equals(
    prefix.subarray(BZIMAGE_SETUP_SIGNATURE_OFFSET),
  )
    ? available
    : null;
};

const readBzImage = (
  prefix: Buffer,
  fileSize: number,
):
  | { kind: "none" }
  | { kind: "unavailable" }
  | { kind: "truncated-signature"; signatureBytes: number }
  | { kind: "truncated"; payload: BzImagePayload }
  | { kind: "payload"; payload: BzImagePayload } => {
  if (prefix.length < 0x206) {
    const signatureBytes = truncatedSetupSignatureBytes(prefix);
    return signatureBytes === null
      ? { kind: "none" }
      : { kind: "truncated-signature", signatureBytes };
  }
  if (prefix.toString("latin1", 0x202, 0x206) !== "HdrS")
    return { kind: "none" };
  const reader = new BinaryReader(prefix, true, "bzImage");
  if (prefix.length < 0x250 || reader.u16(0x206) < 0x0208)
    return { kind: "unavailable" };
  const setupSects = prefix[0x1f1] === 0 ? 4 : (prefix[0x1f1] ?? 4);
  const payload = {
    offset: (setupSects + 1) * 512 + reader.u32(0x248),
    bytes: reader.u32(0x24c),
  };
  if (payload.bytes === 0) return { kind: "unavailable" };
  return payload.offset > fileSize || payload.bytes > fileSize - payload.offset
    ? { kind: "truncated", payload }
    : { kind: "payload", payload };
};

const closedReport = (
  artifact: Report["artifact"],
  format: Report["format"],
  input: InspectKernelBuildConfigInput,
  payload: Report["payload"],
  reason: Reason,
  status: "incomplete" | "unsupported",
  limitation: string,
): Report => ({
  artifact,
  format,
  payload,
  next_probe:
    status === "unsupported"
      ? {
          operation: "external_decompression",
          rationale: `Decompress this ${payload.codec ?? "unrecognized"} payload with an external utility into a separate file, then call inspect_kernel_build_config on that file. REA inflates only a gzip payload inside an x86 bzImage.`,
        }
      : null,
  banner: absentBanner("unknown"),
  config: emptyConfig(input, status, reason),
  coverage: {
    status: status === "incomplete" ? "unknown" : status,
    examined_bytes: 0,
    examined_entries: 0,
  },
  limitations: [...baseLimitations(), limitation],
});

const NOT_SEARCHED =
  "The banner and embedded config were not searched and are not reported as absent.";

const bzImageReport = async (
  span: ByteSpan,
  artifact: Report["artifact"],
  input: InspectKernelBuildConfigInput,
  header: Exclude<ReturnType<typeof readBzImage>, { kind: "none" }>,
  signal: AbortSignal | undefined,
): Promise<Report> => {
  if (header.kind === "unavailable")
    return closedReport(
      artifact,
      "file",
      input,
      {
        container: "bzimage",
        codec: null,
        status: "unavailable",
        offset: null,
        bytes: null,
        inflated_bytes: null,
      },
      "setup_header_payload_unavailable",
      "incomplete",
      `The x86 setup header does not carry a usable payload_offset and payload_length (boot protocol 2.08 or later). ${NOT_SEARCHED}`,
    );
  if (header.kind === "truncated-signature")
    return closedReport(
      artifact,
      "file",
      input,
      {
        container: "bzimage",
        codec: null,
        status: "truncated",
        offset: null,
        bytes: null,
        inflated_bytes: null,
      },
      "payload_truncated",
      "incomplete",
      `The file ends inside the 4-byte HdrS setup header signature at offset 0x202 (${String(header.signatureBytes)} of 4 bytes present). The payload fields and embedded config were not read. ${NOT_SEARCHED}`,
    );
  if (header.kind === "truncated")
    return closedReport(
      artifact,
      "file",
      input,
      {
        container: "bzimage",
        codec: null,
        status: "truncated",
        offset: null,
        bytes: null,
        inflated_bytes: null,
      },
      "payload_truncated",
      "incomplete",
      `The bzImage payload declared by the setup header extends past the file. ${NOT_SEARCHED}`,
    );
  const { payload } = header;
  const codecProbe = await span.readRange(
    payload.offset,
    Math.min(payload.bytes, 16),
  );
  const codec = codecAt(codecProbe, 0);
  const base = {
    container: "bzimage" as const,
    offset: payload.offset,
    bytes: payload.bytes,
  };
  if (codec !== "gzip")
    return closedReport(
      artifact,
      "file",
      input,
      { ...base, codec, status: "unsupported", inflated_bytes: null },
      codec === null
        ? "unrecognized_payload_codec"
        : "payload_codec_unsupported",
      "unsupported",
      `The bzImage payload codec is ${codec ?? "not recognized"} and was not inflated. ${NOT_SEARCHED}`,
    );
  assertArtifactReadActive(signal);
  const body = await span.readRange(payload.offset, payload.bytes);
  const member = await inflateGzipMember(
    body,
    0,
    input.max_payload_bytes,
    signal,
  );
  if (member.kind === "limit")
    budget("max_payload_bytes", input.max_payload_bytes);
  if (member.kind !== "member")
    return closedReport(
      artifact,
      "file",
      input,
      {
        ...base,
        codec,
        status: member.kind === "truncated" ? "truncated" : "malformed",
        inflated_bytes: null,
      },
      member.kind === "truncated"
        ? "payload_truncated"
        : "payload_gzip_invalid",
      "incomplete",
      member.kind === "truncated"
        ? `The bzImage gzip payload ends before its gzip member does. ${NOT_SEARCHED}`
        : `The bzImage gzip payload is not a valid gzip member or fails its CRC-32 or ISIZE check. ${NOT_SEARCHED}`,
    );
  return reportFromSearch(
    artifact,
    "file",
    input,
    {
      span: bufferByteSource(member.output),
      space: "inflated_payload",
      payload: {
        ...base,
        codec,
        status: "inflated",
        inflated_bytes: member.output.length,
      },
      extraLimitations: [
        "Banner and config locations with space inflated_payload are offsets in the inflated bzImage payload, not file offsets.",
      ],
    },
    signal,
  );
};

const ARM_ZIMAGE_MAGIC_OFFSET = 0x24;
const ARM_ZIMAGE_MAGICS = ["18286f01", "016f2818"];

const isArmZImage = (image: Buffer): boolean =>
  ARM_ZIMAGE_MAGICS.includes(
    image.toString("hex", ARM_ZIMAGE_MAGIC_OFFSET, ARM_ZIMAGE_MAGIC_OFFSET + 4),
  );

const isEfiZboot = (image: Buffer): boolean =>
  image.length >= 16 &&
  image.toString("latin1", 0, 2) === "MZ" &&
  image.toString("latin1", 4, 8) === "zimg";

const compressedKernelFile = async (
  span: ByteSpan,
  prefix: Buffer,
): Promise<{
  readonly codec: Report["payload"]["codec"];
  readonly observation: string;
} | null> => {
  const whole = codecAt(prefix, 0);
  if (whole !== null)
    return {
      codec: whole,
      observation: `starts with a ${whole} stream and has no x86 setup header`,
    };
  if (isArmZImage(prefix))
    return {
      codec: null,
      observation:
        "has an ARM zImage header, which does not locate the compressed kernel",
    };
  if (isEfiZboot(prefix)) {
    const payloadOffset = new BinaryReader(prefix, true, "EFI zboot").u32(8);
    return {
      codec: codecAt(await span.readRange(payloadOffset, 16), 0),
      observation: "is an EFI zboot image, which stores its kernel compressed",
    };
  }
  return null;
};

const parseKernelBuildConfigCore = async (
  span: ByteSpan,
  artifact: Report["artifact"],
  input: InspectKernelBuildConfigInput,
  signal?: AbortSignal,
): Promise<Report> => {
  const prefix = await span.readRange(0, Math.min(span.size, 0x250));
  const elf = hasElfMagic(prefix);
  if (!elf) {
    const header = readBzImage(prefix, span.size);
    if (header.kind !== "none")
      return bzImageReport(span, artifact, input, header, signal);
    const compressed = await compressedKernelFile(span, prefix);
    if (compressed !== null)
      return closedReport(
        artifact,
        "file",
        input,
        {
          container: "file",
          codec: compressed.codec,
          status: "unsupported",
          offset: 0,
          bytes: span.size,
          inflated_bytes: null,
        },
        "payload_codec_unsupported",
        "unsupported",
        `This file ${compressed.observation}. It was not inflated. ${NOT_SEARCHED}`,
      );
  }
  return reportFromSearch(
    artifact,
    elf ? "elf" : "file",
    input,
    {
      span,
      space: "file",
      payload: {
        container: "file",
        codec: null,
        status: "uncompressed",
        offset: null,
        bytes: null,
        inflated_bytes: null,
      },
      extraLimitations: [],
    },
    signal,
  );
};

export const parseKernelBuildConfigFromHandle = async (
  source: ByteSource,
  artifact: Report["artifact"],
  input: InspectKernelBuildConfigInput,
  signal?: AbortSignal,
): Promise<Report> =>
  parseKernelBuildConfigCore(sourceSpan(source), artifact, input, signal);
