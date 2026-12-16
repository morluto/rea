import { isUtf8 } from "node:buffer";

import { Budget } from "../budget.js";
import { decodeLimit } from "../parseFailure.js";
import {
  ANDROID_BUGREPORT_FORMAT,
  ANDROID_BUGREPORT_HEADER_FIELDS,
  androidBugreportMarker,
  type AndroidBugreport,
  type AndroidBugreportHeaderField,
} from "./bugreport.js";

type Section = AndroidBugreport["sections"][number];
type Service = AndroidBugreport["services"][number];
type Header = NonNullable<AndroidBugreport["header"]>;

/** What one pass over a dumpstate text report established. */
export interface AndroidBugreportScan {
  /** Null when no header field was printed before the first section. */
  readonly header: Header | null;
  readonly sections: Section[];
  readonly services: Service[];
  readonly unmatchedDurations: AndroidBugreport["unmatched_durations"];
  readonly lines: number;
  readonly bytes: number;
  /** Lines cut at the line budget that began like a marker. */
  readonly truncatedMarkerLines: number;
  /** Header fields whose line was cut at the line budget, so they were not read. */
  readonly truncatedHeaderFields: (keyof Header)[];
  /** Header fields whose only printed value is not valid UTF-8, so they were not read. */
  readonly undecodableHeaderFields: (keyof Header)[];
  /** Recognized markers whose text was not valid UTF-8. */
  readonly undecodableMarkerLines: number;
  /** dumpsys duration lines naming no service dump still awaiting one. */
  readonly unmatchedServiceDurations: number;
}

const HEADER_KEYS: ReadonlyMap<string, AndroidBugreportHeaderField> = new Map(
  Object.entries(ANDROID_BUGREPORT_HEADER_FIELDS),
);
const DUMPSTATE_TIME = "== dumpstate: ";
const MARKER_PREFIXES = ["------ ", "DUMP OF SERVICE ", "--------- "] as const;
const NEWLINE = 0x0a;

const emptyHeader = (): Header => ({
  dumpstate_time: null,
  build: null,
  build_fingerprint: null,
  bootloader: null,
  radio: null,
  network: null,
  sdk_version: null,
  kernel: null,
  uptime: null,
  format_version: null,
  dumpstate_info: null,
});

/**
 * Index a dumpstate text report from its bytes as they arrive. Only the
 * leading `maxLineBytes` of the current line are held, so memory does not
 * grow with the report or with one long log line. Section bodies are not
 * interpreted.
 */
export class AndroidBugreportScanner {
  readonly #maxLineBytes: number;
  readonly #records: Budget;
  readonly #line: Buffer;
  // not-an-allowance: length of the line being scanned; bytes past the kept prefix are skipped, not refused.
  #lineBytes = 0;
  #lineStart = 0;
  #lines = 0;
  #header = emptyHeader();
  #headerSeen = false;
  readonly #sections: Section[] = [];
  readonly #services: Service[] = [];
  readonly #unmatched: AndroidBugreport["unmatched_durations"] = [];
  // Records awaiting dumpstate's duration line, newest last, by title or name.
  readonly #openSections = new Map<string, Section[]>();
  readonly #openServices = new Map<string, Service[]>();
  #currentService: Service | undefined;
  #truncatedMarkerLines = 0;
  readonly #truncatedHeaderFields = new Set<keyof Header>();
  readonly #undecodableHeaderFields = new Set<keyof Header>();
  #undecodableMarkerLines = 0;
  #unmatchedServiceDurations = 0;

  constructor(limits: {
    readonly maxLineBytes: number;
    readonly maxRecords: number;
  }) {
    this.#maxLineBytes = limits.maxLineBytes;
    this.#records = new Budget(limits.maxRecords);
    this.#line = Buffer.alloc(limits.maxLineBytes);
  }

  /** Scan the next bytes of the report. */
  push(chunk: Uint8Array): void {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(NEWLINE, from);
      const end = newline === -1 ? chunk.length : newline;
      const kept = Math.min(
        end - from,
        this.#maxLineBytes - Math.min(this.#lineBytes, this.#maxLineBytes),
      );
      if (kept > 0)
        this.#line.set(chunk.subarray(from, from + kept), this.#lineBytes);
      this.#lineBytes += end - from;
      if (newline === -1) break;
      this.#endLine(1);
      from = newline + 1;
    }
  }

  /** Close the last line and every open extent. */
  finish(): AndroidBugreportScan {
    if (this.#lineBytes > 0) this.#endLine(0);
    this.#closeService(this.#lines + 1, this.#lineStart);
    this.#closeSection(this.#lines + 1, this.#lineStart);
    return {
      header: this.#headerSeen ? this.#header : null,
      sections: this.#sections,
      services: this.#services,
      unmatchedDurations: this.#unmatched,
      lines: this.#lines,
      bytes: this.#lineStart,
      truncatedMarkerLines: this.#truncatedMarkerLines,
      truncatedHeaderFields: [...this.#truncatedHeaderFields],
      undecodableHeaderFields: [...this.#undecodableHeaderFields].filter(
        (field) => this.#header[field] === null,
      ),
      undecodableMarkerLines: this.#undecodableMarkerLines,
      unmatchedServiceDurations: this.#unmatchedServiceDurations,
    };
  }

  #endLine(terminator: number): void {
    this.#lines += 1;
    const truncated = this.#lineBytes > this.#maxLineBytes;
    const held = Math.min(this.#lineBytes, this.#maxLineBytes);
    // Only a line that can be a marker or header field is decoded.
    const first = held === 0 ? 0 : this.#line[0]!;
    if (
      first === 0x2d /* - */ ||
      first === 0x44 /* D */ ||
      !this.#sections.length
    )
      this.#readLine(
        this.#line.toString("utf8", 0, held),
        truncated,
        // Validity is decided on the bytes, before decoding substitutes any.
        truncated || isUtf8(this.#line.subarray(0, held)),
      );
    this.#lineStart += this.#lineBytes + terminator;
    this.#lineBytes = 0;
  }

  #readLine(raw: string, truncated: boolean, valid: boolean): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (truncated) {
      if (MARKER_PREFIXES.some((prefix) => line.startsWith(prefix)))
        this.#truncatedMarkerLines += 1;
      // A header field that was cut is unread, not absent.
      else if (this.#sections.length === 0) {
        const field = this.#headerFieldOf(line);
        if (field !== undefined && this.#header[field] === null)
          this.#truncatedHeaderFields.add(field);
      }
      return;
    }
    const marker = androidBugreportMarker(line);
    if (marker === undefined) {
      if (this.#sections.length === 0) this.#readHeaderLine(line, valid);
      return;
    }
    if (!valid) this.#undecodableMarkerLines += 1;
    const at = { line: this.#lines, byte_offset: this.#lineStart };
    switch (marker.kind) {
      case "section": {
        this.#closeService(at.line, at.byte_offset);
        this.#closeSection(at.line, at.byte_offset);
        this.#charge();
        const section: Section = {
          title: marker.title,
          command: marker.command,
          ...at,
          line_count: 1,
          byte_length: 0,
          duration_seconds: null,
        };
        this.#sections.push(section);
        this.#await(this.#openSections, marker.title, section);
        return;
      }
      case "service": {
        this.#closeService(at.line, at.byte_offset);
        this.#charge();
        const service: Service = {
          name: marker.name,
          priority: marker.priority,
          section:
            this.#sections.length === 0 ? null : this.#sections.length - 1,
          ...at,
          line_count: 1,
          byte_length: 0,
          duration_seconds: null,
        };
        this.#services.push(service);
        this.#currentService = service;
        this.#await(this.#openServices, marker.name, service);
        return;
      }
      case "section-duration": {
        const section = this.#openSections.get(marker.title)?.pop();
        if (section !== undefined) section.duration_seconds = marker.seconds;
        else {
          this.#charge();
          this.#unmatched.push({
            title: marker.title,
            seconds: marker.seconds,
            line: at.line,
          });
        }
        return;
      }
      case "service-duration": {
        const service = this.#openServices.get(marker.name)?.pop();
        if (service === undefined) this.#unmatchedServiceDurations += 1;
        else service.duration_seconds = marker.seconds;
      }
    }
  }

  /** The header field a line carries, by its leading key. */
  #headerFieldOf(line: string): keyof Header | undefined {
    if (line.startsWith(DUMPSTATE_TIME)) return "dumpstate_time";
    const colon = line.indexOf(": ");
    return colon === -1 ? undefined : HEADER_KEYS.get(line.slice(0, colon));
  }

  #readHeaderLine(line: string, valid: boolean): void {
    const field = this.#headerFieldOf(line);
    if (field === undefined || this.#header[field] !== null) return;
    // A value with undecodable bytes is not the device's text; leave the
    // field unread and name it. Keys are ASCII, so the field is still known.
    if (!valid) {
      this.#undecodableHeaderFields.add(field);
      return;
    }
    if (field === "dumpstate_time") {
      this.#header.dumpstate_time =
        line.slice(DUMPSTATE_TIME.length).trim() || null;
      this.#headerSeen ||= this.#header.dumpstate_time !== null;
      return;
    }
    const colon = line.indexOf(": ");
    const value = line.slice(colon + 2).trim();
    if (value === "") return;
    this.#header[field] = value;
    this.#headerSeen = true;
  }

  #await<Record>(
    open: Map<string, Record[]>,
    key: string,
    record: Record,
  ): void {
    const waiting = open.get(key);
    if (waiting === undefined) open.set(key, [record]);
    else waiting.push(record);
  }

  #closeSection(nextLine: number, nextOffset: number): void {
    const section = this.#sections.at(-1);
    if (section === undefined) return;
    section.line_count = nextLine - section.line;
    section.byte_length = nextOffset - section.byte_offset;
  }

  #closeService(nextLine: number, nextOffset: number): void {
    const service = this.#currentService;
    if (service === undefined) return;
    service.line_count = nextLine - service.line;
    service.byte_length = nextOffset - service.byte_offset;
    this.#currentService = undefined;
  }

  #charge(): void {
    const maximum = this.#records.maximum;
    this.#records.charge(1, () =>
      decodeLimit(
        ANDROID_BUGREPORT_FORMAT,
        `The main report has more than ${String(maximum)} sections and service dumps, above the max_records budget.`,
        { name: "max_records", maximum },
      ),
    );
  }
}
