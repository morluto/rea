import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  BAML_HEADER_BYTES,
  BAML_SIGNATURE_BYTES,
  hasBamlHeader,
} from "../domain/managed/baml.js";
import { hasHermesBytecodeHeader } from "../domain/javascript/hermesBytecode.js";
import { truncatedInput } from "../domain/parseFailure.js";
import {
  LABVIEW_RSRC_MAGIC,
  startsWithLabviewRsrcMagic,
} from "../domain/labview/labviewArtifact.js";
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
    magicBytes: BAML_SIGNATURE_BYTES,
    allowPartialMagic: true,
    matches: (prefix: Uint8Array, fileSize: number) =>
      fileSize >= BAML_SIGNATURE_BYTES && hasBamlHeader(prefix, fileSize),
    malformed: "BAML header magic does not match",
    required: `BAML header needs ${String(BAML_HEADER_BYTES)} bytes`,
  },
  "labview-rsrc": {
    label: "LabVIEW RSRC container",
    bytes: 32,
    magicBytes: LABVIEW_RSRC_MAGIC.length,
    allowPartialMagic: true,
    matches: (prefix: Uint8Array, fileSize: number) =>
      fileSize >= LABVIEW_RSRC_MAGIC.length &&
      prefix.length >= LABVIEW_RSRC_MAGIC.length &&
      startsWithLabviewRsrcMagic(prefix),
    malformed: "LabVIEW RSRC header magic does not match",
    required: "LabVIEW RSRC header needs 32 bytes after its 6-byte magic",
  },
  "hermes-bytecode": {
    label: "Hermes bytecode",
    bytes: 12,
    magicBytes: 8,
    matches: hasHermesBytecodeHeader,
    malformed: "Hermes bytecode magic does not match",
    required:
      "Hermes bytecode header needs its 8-byte magic and 4-byte version",
  },
  "windows-shortcut": {
    label: "Windows shortcut",
    bytes: SHELL_LINK_HEADER_BYTES,
    magicBytes: SHELL_LINK_HEADER_BYTES,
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
    if (
      "allowPartialMagic" in header &&
      header.allowPartialMagic === true &&
      initial.size < header.magicBytes
    )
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
