import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  BINARY_PLIST_HEADER_BYTES,
  endsInsideBinaryPlistMagic,
  hasBinaryPlistHeaderPrefix,
} from "../domain/apple/appleArchiveFormat.js";
import { hasHermesBytecodeHeader } from "../domain/javascript/hermesBytecode.js";
import { observePythonBytecodePrefix } from "../domain/python/pythonBytecodeIdentity.js";
import { PYTHON_PYC_HEADER_BYTES } from "../domain/python/pythonPyc.js";
import { truncatedInput } from "../domain/parseFailure.js";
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
