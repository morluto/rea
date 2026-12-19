import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  hasWindowsShortcutHeader,
  SHELL_LINK_HEADER_BYTES,
} from "../domain/windows/windowsShortcutHeader.js";
import { truncatedInput } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure, malformedArtifact } from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

export class WindowsShortcutArtifactReader extends PositionalArtifactReader<never> {
  override readonly format = "windows-shortcut" as const;
  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "Windows shortcut", admitted);
  }
  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<never>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const available = Math.min(initial.size, SHELL_LINK_HEADER_BYTES);
    const prefix = await readArtifactFileBytes(
      "windows-shortcut",
      handle,
      0,
      available,
      initial.size,
      signal,
    );
    if (!hasWindowsShortcutHeader(prefix))
      throw malformedArtifact(
        "windows-shortcut",
        "Windows shortcut header magic does not match",
      );
    if (available < SHELL_LINK_HEADER_BYTES) {
      const extent = {
        availableBytes: initial.size,
        requiredBytes: SHELL_LINK_HEADER_BYTES,
      };
      throw artifactParseFailure(
        truncatedInput(
          "windows-shortcut",
          `ShellLinkHeader needs ${String(SHELL_LINK_HEADER_BYTES)} bytes; the file holds ${String(initial.size)}`,
          { offset: 0, field: "header", extent },
        ),
        signal,
      );
    }
    return { entries: [], coverage: { status: "complete", limitations: [] } };
  }
}
