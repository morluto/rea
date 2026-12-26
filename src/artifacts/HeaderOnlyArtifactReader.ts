import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  BINARY_PLIST_HEADER_BYTES,
  endsInsideBinaryPlistMagic,
  hasBinaryPlistHeaderPrefix,
} from "../domain/apple/appleArchiveFormat.js";
import {
  EVTX_FILE_HEADER_BYTES,
  hasEvtxHeader,
} from "../domain/evtxArchive/evtxArchiveFormat.js";
import { BAML_HEADER_BYTES, hasBamlHeader } from "../domain/managed/baml.js";
import {
  hasNetTraceHeader,
  NETTRACE_IDENTITY_BYTES,
} from "../domain/netTrace/netTraceFormat.js";
import {
  hasWindowsMinidumpSignature,
  WINDOWS_MINIDUMP_HEADER_BYTES,
} from "../domain/native/windowsMinidumpFormat.js";
import { hasHermesBytecodeHeader } from "../domain/javascript/hermesBytecode.js";
import {
  hasLabviewRsrcHeader,
  LABVIEW_RSRC_HEADER_BYTES,
} from "../domain/labview/labviewArtifact.js";
import { observePythonBytecodePrefix } from "../domain/python/pythonBytecodeIdentity.js";
import { PYTHON_PYC_HEADER_BYTES } from "../domain/python/pythonPyc.js";
import { truncatedInput } from "../domain/parseFailure.js";
import {
  hasSqliteHeader,
  SQLITE_DATABASE_HEADER_BYTES,
} from "../domain/sqliteFormat.js";
import {
  hasWindowsShortcutHeader,
  SHELL_LINK_HEADER_BYTES,
} from "../domain/windows/windowsShortcutHeader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure, malformedArtifact } from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const headers = {
  baml: {
    label: "BAML document",
    bytes: BAML_HEADER_BYTES,
    matches: hasBamlHeader,
    malformed: "BAML header magic does not match",
    required: `BAML header needs ${String(BAML_HEADER_BYTES)} bytes`,
  },
  "labview-rsrc": {
    label: "LabVIEW RSRC container",
    bytes: LABVIEW_RSRC_HEADER_BYTES,
    matches: hasLabviewRsrcHeader,
    malformed: "LabVIEW RSRC header magic does not match",
    required: `LabVIEW RSRC header needs ${String(LABVIEW_RSRC_HEADER_BYTES)} bytes`,
  },
  evtx: {
    label: "EVTX event log",
    bytes: EVTX_FILE_HEADER_BYTES,
    matches: hasEvtxHeader,
    malformed: "EVTX header magic does not match",
    required: `EVTX file header needs ${String(EVTX_FILE_HEADER_BYTES)} bytes`,
  },
  nettrace: {
    label: ".NET EventPipe trace",
    bytes: NETTRACE_IDENTITY_BYTES,
    matches: hasNetTraceHeader,
    malformed: "NetTrace header magic does not match",
    required: `NetTrace header needs ${String(NETTRACE_IDENTITY_BYTES)} bytes`,
  },
  "windows-minidump": {
    label: "Windows minidump",
    bytes: WINDOWS_MINIDUMP_HEADER_BYTES,
    matches: hasWindowsMinidumpSignature,
    malformed: "Windows minidump signature does not match",
    required: `Windows minidump header needs ${String(WINDOWS_MINIDUMP_HEADER_BYTES)} bytes`,
  },
  sqlite: {
    label: "SQLite database",
    bytes: SQLITE_DATABASE_HEADER_BYTES,
    matches: hasSqliteHeader,
    malformed: "SQLite header magic does not match",
    required: `SQLite database header needs ${String(SQLITE_DATABASE_HEADER_BYTES)} bytes`,
  },
  "hermes-bytecode": {
    label: "Hermes bytecode",
    bytes: 12,
    matches: hasHermesBytecodeHeader,
    malformed: "Hermes bytecode magic does not match",
    required:
      "Hermes bytecode header needs its 8-byte magic and 4-byte version",
  },
  plist: {
    label: "plist",
    bytes: BINARY_PLIST_HEADER_BYTES,
    matches: (prefix: Uint8Array, fileSize: number) =>
      hasBinaryPlistHeaderPrefix(prefix) ||
      endsInsideBinaryPlistMagic(prefix, fileSize),
    required: `Binary plist header needs ${String(BINARY_PLIST_HEADER_BYTES)} bytes`,
    admitsOtherEncodings: true,
  },
  "python-pyc": {
    label: "python-pyc",
    bytes: PYTHON_PYC_HEADER_BYTES,
    headerBytes: (prefix: Uint8Array) => {
      const observed = observePythonBytecodePrefix(prefix);
      return observed.state === "framed"
        ? observed.identity?.headerBytes
        : undefined;
    },
    malformed: "python-pyc magic does not match",
    required: (bytes: number) =>
      `CPython pyc header needs ${String(bytes)} bytes`,
  },
  "windows-shortcut": {
    label: "Windows shortcut",
    bytes: SHELL_LINK_HEADER_BYTES,
    matches: hasWindowsShortcutHeader,
    malformed: "Windows shortcut header magic does not match",
    required: `ShellLinkHeader needs ${String(SHELL_LINK_HEADER_BYTES)} bytes`,
  },
} as const;

export class HeaderOnlyArtifactReader extends PositionalArtifactReader<never> {
  constructor(
    path: string,
    override readonly format: keyof typeof headers,
    admitted?: StableRegularFileDescriptor,
  ) {
    super(path, headers[format].label, admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<never>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const header = headers[this.format];
    const available = Math.min(initial.size, header.bytes);
    const prefix = await readArtifactFileBytes(
      this.format,
      handle,
      0,
      available,
      initial.size,
      signal,
    );
    const requiredBytes =
      "headerBytes" in header
        ? header.headerBytes(prefix)
        : header.matches(prefix, initial.size)
          ? header.bytes
          : undefined;
    if (requiredBytes === undefined) {
      if ("admitsOtherEncodings" in header)
        return {
          entries: [],
          coverage: { status: "complete", limitations: [] },
        };
      throw malformedArtifact(this.format, header.malformed);
    }
    if (available < requiredBytes) {
      const required =
        typeof header.required === "function"
          ? header.required(requiredBytes)
          : header.required;
      throw artifactParseFailure(
        truncatedInput(
          this.format,
          `${required}; the file holds ${String(initial.size)}`,
          {
            offset: 0,
            field: "header",
            extent: { availableBytes: available, requiredBytes },
          },
        ),
        signal,
      );
    }
    return { entries: [], coverage: { status: "complete", limitations: [] } };
  }
}
