import type { ParseFailureError } from "../domain/parseFailure.js";
import {
  DEFAULT_ANDROID_VBMETA_READER_LIMITS,
  type AndroidVbmetaReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  ANDROID_VBMETA_LIMIT_SETTINGS,
  AVB_HEADER_SIZE,
  androidVbmetaImageExtent,
  parseAndroidVbmeta,
  type AndroidVbmetaChild,
} from "../domain/firmware/androidVbmeta.js";
import type {
  AndroidVbmetaDescriptorEntryMetadata,
  AndroidVbmetaEntryMetadata,
  AndroidVbmetaMetadata,
} from "../domain/formatMetadata/androidAndSystemMetadata.js";
import {
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

// Fixed I/O chunk size bounds temporary buffers, not the admitted image size.
const PADDING_SCAN_CHUNK_BYTES = 64 * 1024;

type VbmetaEntry = PositionalArtifactEntry & {
  readonly formatMetadata:
    | AndroidVbmetaEntryMetadata
    | AndroidVbmetaDescriptorEntryMetadata;
};

export class AndroidVbmetaArtifactReader extends PositionalArtifactReader<AndroidVbmetaMetadata> {
  override readonly format = "android-vbmeta" as const;
  readonly #limits: AndroidVbmetaReaderLimits;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: AndroidVbmetaReaderLimits = DEFAULT_ANDROID_VBMETA_READER_LIMITS,
  ) {
    super(path, "Android vbmeta", admitted);
    this.#limits = limits;
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<AndroidVbmetaMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const readBytes = createExactArtifactRead(
      this.format,
      handle,
      initial.size,
      signal,
    );
    const headerBytes = await readBytes(
      0,
      Math.min(initial.size, AVB_HEADER_SIZE),
    );
    this.assertOpen(signal);
    const extent = androidVbmetaImageExtent(
      headerBytes,
      initial.size,
      this.#limits,
    );
    if (!extent.ok) throw parseFailure(extent.error);
    const imageBytes = await readBytes(0, extent.value.imageSize);
    this.assertOpen(signal);
    const parsed = parseAndroidVbmeta(imageBytes, initial.size, this.#limits);
    if (!parsed.ok) throw parseFailure(parsed.error);
    // avbtool may append NUL padding. Inspect it in bounded chunks, borrowing
    // the auxiliary-block allowance for this optional scan rather than refusing
    // a larger carrier or reading its entire tail.
    let paddingEnd = parsed.value.imageSize;
    const scanEnd =
      paddingEnd +
      Math.min(initial.size - paddingEnd, this.#limits.auxiliary_block_bytes);
    while (paddingEnd < scanEnd) {
      const chunk = await readBytes(
        paddingEnd,
        Math.min(PADDING_SCAN_CHUNK_BYTES, scanEnd - paddingEnd),
      );
      const nonzero = chunk.findIndex((byte) => byte !== 0);
      paddingEnd += nonzero === -1 ? chunk.length : nonzero;
      if (nonzero !== -1) break;
    }
    const limitations = [...parsed.value.limitations];
    if (paddingEnd < initial.size)
      limitations.push(
        `${String(initial.size - paddingEnd)} byte(s) starting at offset ${String(paddingEnd)} after the vbmeta image were not explained: ${paddingEnd === scanEnd ? "the optional padding scan exhausted artifact_limits.android_vbmeta.auxiliary_block_bytes" : "the tail contains non-NUL data"}. They were not exposed as entries.`,
      );
    return {
      entries: parsed.value.children.map(entryFor),
      formatMetadata: {
        kind: "android-vbmeta",
        ...parsed.value.metadata,
      },
      coverage: {
        status:
          parsed.value.layoutSupported &&
          parsed.value.unknownHeaderFlags === 0 &&
          parsed.value.authenticationAccounted &&
          parsed.value.auxiliaryAccounted &&
          parsed.value.metadata.descriptor_failure === null &&
          paddingEnd === initial.size
            ? "complete"
            : "unknown",
        limitations,
      },
    };
  }
}

const parseFailure = (failure: ParseFailureError): unknown => {
  const facts = failure.failure;
  if (facts.kind === "limit") {
    const selected = ANDROID_VBMETA_LIMIT_SETTINGS.get(facts.limit.name);
    if (selected !== undefined)
      return artifactReaderLimitFailure(
        `artifact_limits.android_vbmeta.${selected.setting}`,
        facts.limit.maximum,
        selected.unit,
        facts.limit.required,
        "capacity",
      );
  }
  return artifactParseFailure(failure, undefined, () => "capacity");
};

const entryFor = (child: AndroidVbmetaChild): VbmetaEntry => ({
  path: child.path,
  kind: "file",
  declaredSize: child.size,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: child.offset,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [],
  adapterKey: `android-vbmeta:${child.path}`,
  formatMetadata:
    child.role === "descriptor"
      ? {
          kind: "android-vbmeta-descriptor",
          index: child.index,
          tag: String(child.descriptor.tag),
          tag_name: child.descriptor.tag_name,
          descriptor_size: child.size,
        }
      : { kind: "android-vbmeta-entry", role: child.role },
  sourcePath: child.path,
});
