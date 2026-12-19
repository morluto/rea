import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  BINARY_PLIST_HEADER_BYTES,
  hasBinaryPlistHeaderPrefix,
} from "../domain/apple/appleArchiveFormat.js";
import { hasHermesBytecodeHeader } from "../domain/javascript/hermesBytecode.js";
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
    matches: (prefix: Uint8Array, _fileSize: number) =>
      hasBinaryPlistHeaderPrefix(prefix),
    malformed: "Binary plist header does not match",
    required: `Binary plist header needs ${String(BINARY_PLIST_HEADER_BYTES)} bytes`,
    applies: (prefix: Uint8Array) => hasBinaryPlistHeaderPrefix(prefix),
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
    if ("applies" in header && !header.applies(prefix))
      return { entries: [], coverage: { status: "complete", limitations: [] } };
    if (!header.matches(prefix, initial.size))
      throw malformedArtifact(this.format, header.malformed);
    if (available < header.bytes)
      throw artifactParseFailure(
        truncatedInput(
          this.format,
          `${header.required}; the file holds ${String(initial.size)}`,
          {
            offset: 0,
            field: "header",
            extent: { availableBytes: available, requiredBytes: header.bytes },
          },
        ),
        signal,
      );
    return { entries: [], coverage: { status: "complete", limitations: [] } };
  }
}
