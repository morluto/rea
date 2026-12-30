import type { Entry } from "@zip.js/zip.js";
import type {
  JavaCardCapMetadata,
  JavaCardComponentStatus,
} from "../domain/formatMetadata/javaCardCapMetadata.js";
import {
  JAVA_CARD_COMPONENT_MAX_BYTES,
  parseJavaCardApplets,
  parseJavaCardComponentPath,
  parseJavaCardHeader,
} from "../domain/java/javaCardCap.js";
import { assertArtifactReadActive } from "./ArtifactFileOperation.js";
import type { ArtifactReaderTraversal } from "./ArtifactReader.js";
import {
  isZipFileEntry,
  readBoundedZipMember,
  zipMemberSize,
} from "./boundedZipMember.js";

const MAX_LISTED_COMPONENTS = 256;

export interface JavaCardIdentityComponent {
  readonly kind: "header" | "applet";
  readonly directory: string;
}

type ZipJavaCardComponent = {
  readonly entry: Entry;
  readonly directory: string;
};

export class ZipJavaCardComponents {
  readonly #listed: JavaCardCapMetadata["components"] = [];
  readonly #headers: ZipJavaCardComponent[] = [];
  readonly #applets: ZipJavaCardComponent[] = [];
  #count = 0;

  add(entry: Entry, path: string): JavaCardIdentityComponent | undefined {
    const component = parseJavaCardComponentPath(path);
    if (component === undefined || entry.directory) return;
    const { directory, name } = component;
    this.#count++;
    if (this.#listed.length < MAX_LISTED_COMPONENTS)
      this.#listed.push({
        name,
        path,
        size: zipMemberSize(entry.uncompressedSize),
      });
    const kind = name.toLowerCase();
    if (kind === "header") this.#headers.push({ directory, entry });
    else if (kind === "applet") this.#applets.push({ directory, entry });
    else return undefined;
    return { kind, directory };
  }

  async observe(
    coverage: ArtifactReaderTraversal,
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly metadata: JavaCardCapMetadata;
        readonly coverage: ArtifactReaderTraversal;
      }
    | undefined
  > {
    const [selectedHeader] = this.#headers;
    if (selectedHeader === undefined) return undefined;
    const directoryComplete = coverage.status === "complete";
    const header = await readComponent(
      this.#headers,
      parseJavaCardHeader,
      directoryComplete,
      signal,
    );
    const applets =
      this.#headers.length > 1
        ? { status: "ambiguous" as const, value: undefined }
        : await readComponent(
            this.#applets.filter(
              ({ directory }) => directory === selectedHeader.directory,
            ),
            header.value?.status === "unsupported"
              ? "unsupported"
              : parseJavaCardApplets,
            directoryComplete,
            signal,
          );
    const unknownHeaderFlags = header.value?.unknownFlags ?? 0;
    const reportedCoverage: ArtifactReaderTraversal =
      unknownHeaderFlags === 0
        ? coverage
        : {
            ...coverage,
            status:
              coverage.status === "complete" ? "unknown" : coverage.status,
            limitations: [
              ...coverage.limitations,
              `Java Card header flags set undefined bits 0x${unknownHeaderFlags.toString(16)}; they are reported but not interpreted.`,
            ],
          };
    return {
      metadata: {
        kind: "java-card-cap",
        header_status: header.value?.status ?? header.status,
        format_version: header.value?.format_version ?? null,
        flags: header.value?.flags ?? null,
        package: header.value?.package ?? null,
        applet_status: applets.status,
        applets: applets.value ?? [],
        component_count: this.#count,
        components: this.#listed,
      },
      coverage: reportedCoverage,
    };
  }
}

const readComponent = async <Value>(
  components: readonly ZipJavaCardComponent[],
  parse: ((bytes: Uint8Array) => Value | undefined) | "unsupported",
  directoryComplete: boolean,
  signal: AbortSignal | undefined,
): Promise<{
  readonly status: JavaCardComponentStatus;
  readonly value: Value | undefined;
}> => {
  const without = (status: JavaCardComponentStatus) => ({
    status,
    value: undefined,
  });
  const [component] = components;
  if (components.length > 1) return without("ambiguous");
  if (!directoryComplete) return without("incomplete-directory");
  if (component === undefined) return without("absent");
  const { entry } = component;
  if (!isZipFileEntry(entry) || entry.symlink || entry.encrypted)
    return without("unreadable");
  if (
    (zipMemberSize(entry.uncompressedSize) ?? Infinity) >
    JAVA_CARD_COMPONENT_MAX_BYTES
  )
    return without("malformed");
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedZipMember(
      entry,
      signal,
      JAVA_CARD_COMPONENT_MAX_BYTES,
      () => new Error("Java Card component exceeds its 16-bit size"),
    );
  } catch {
    assertArtifactReadActive(signal);
    return without("unreadable");
  }
  if (parse === "unsupported") return without("unsupported");
  const value = parse(bytes);
  return value === undefined ? without("malformed") : { status: "read", value };
};
