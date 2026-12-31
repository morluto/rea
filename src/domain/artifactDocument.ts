import { BinaryReader } from "./binaryContainer.js";
import { Budget } from "./budget.js";
import { utf16XmlDeclarationStart } from "./propertyListXmlText.js";
import { byteOrderMarkEncoding } from "./textByteOrderMark.js";
import { API_CONTRACT_MAX_FILE_BYTES } from "./apiContract/apiContract.js";
import { OpenApiJsonIdentity } from "./apiContract/openApiIdentity.js";
import { MAX_INSPECT_MAVEN_GRADLE_METADATA_FILE_BYTES } from "./java/mavenGradleMetadata.js";
import { isMavenPom } from "./java/mavenPomIdentity.js";

export const ARTIFACT_LEADING_BYTES = 16;
export type ArtifactDocumentFormat = "maven-pom" | "openapi-json";

const xmlSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 9 || byte === 10 || byte === 13;

const documentStart = (
  bytes: Uint8Array,
): ArtifactDocumentFormat | null | undefined => {
  const mark = byteOrderMarkEncoding(bytes);
  if (mark === "utf-32") return null;
  if (mark !== null) {
    if (bytes.length < 4) return "maven-pom";
    const first = new BinaryReader(
      Buffer.from(bytes.buffer, bytes.byteOffset, 4),
      mark === "utf-16le",
      "maven-pom",
    ).u16(2);
    return first === 0x3c || xmlSpace(first) ? "maven-pom" : null;
  }
  if (utf16XmlDeclarationStart(bytes) !== undefined) return "maven-pom";
  if (
    bytes[0] === 0xef &&
    (bytes.length < 3 || (bytes[1] === 0xbb && bytes[2] === 0xbf))
  )
    return "maven-pom";
  if (bytes.length === 1 && (bytes[0] === 0xfe || bytes[0] === 0xff))
    return "maven-pom";
  for (const byte of bytes) {
    if (xmlSpace(byte)) continue;
    if (byte === 0x7b) return "openapi-json";
    if (byte === 0x3c) return "maven-pom";
    return null;
  }
  return undefined;
};

const readLimit = (
  candidate: ArtifactDocumentFormat | null | undefined,
): number =>
  candidate === null
    ? 0
    : candidate === "maven-pom"
      ? MAX_INSPECT_MAVEN_GRADLE_METADATA_FILE_BYTES
      : API_CONTRACT_MAX_FILE_BYTES;

export class ArtifactDocumentProbe {
  #candidate: ArtifactDocumentFormat | null | undefined;
  #json: OpenApiJsonIdentity | undefined;
  #xml: Buffer | undefined;
  readonly #bytes = new Budget(API_CONTRACT_MAX_FILE_BYTES);

  constructor(private readonly fileSize?: number) {}

  get limit(): number {
    const maximum = readLimit(this.#candidate);
    return this.fileSize !== undefined && this.fileSize > maximum ? 0 : maximum;
  }

  write(bytes: Uint8Array): void {
    if (this.#candidate === null || bytes.length === 0) return;
    if (this.#candidate === undefined) this.#candidate = documentStart(bytes);
    const before = this.#bytes.used;
    if (!this.#bytes.tryCharge(bytes.length) || this.#bytes.used > this.limit) {
      this.#candidate = null;
      this.#xml = undefined;
      this.#json = undefined;
      return;
    }
    if (this.#candidate === "openapi-json") {
      this.#xml = undefined;
      const json = (this.#json ??= new OpenApiJsonIdentity());
      if (!json.write(bytes)) {
        this.#candidate = null;
        this.#json = undefined;
      }
      return;
    }
    const size = this.#bytes.used;
    if (size > MAX_INSPECT_MAVEN_GRADLE_METADATA_FILE_BYTES) {
      this.#xml = undefined;
      return;
    }
    if (this.#xml === undefined || size > this.#xml.length) {
      const capacity = Math.min(
        MAX_INSPECT_MAVEN_GRADLE_METADATA_FILE_BYTES,
        Math.max(size, 2 * (this.#xml?.length ?? 0)),
      );
      const next = Buffer.allocUnsafe(capacity);
      if (this.#xml !== undefined) next.set(this.#xml.subarray(0, before));
      this.#xml = next;
    }
    this.#xml.set(bytes, before);
  }

  finish(fileSize: number): ArtifactDocumentFormat | null {
    if (this.#bytes.used !== fileSize) return null;
    if (this.#candidate === "openapi-json" && this.#json?.finish())
      return "openapi-json";
    if (
      this.#candidate === "maven-pom" &&
      this.#xml !== undefined &&
      isMavenPom(this.#xml.subarray(0, fileSize))
    )
      return "maven-pom";
    return null;
  }
}

export const recognizeArtifactDocument = ({
  prefix,
  fileSize,
  documentFormat,
}: {
  readonly prefix: Uint8Array;
  readonly fileSize: number;
  readonly documentFormat?: ArtifactDocumentFormat | null | undefined;
}) => {
  if (documentFormat !== undefined)
    return documentFormat === null
      ? undefined
      : { state: "recognized" as const, format: documentFormat };
  if (prefix.length === 0) return undefined;
  const candidate = documentStart(prefix);
  if (fileSize > readLimit(candidate)) return undefined;
  if (prefix.length < fileSize)
    return {
      state: "needs-input" as const,
      format: candidate ?? "openapi-json",
    };
  if (candidate === "maven-pom")
    return isMavenPom(prefix)
      ? { state: "recognized" as const, format: candidate }
      : undefined;
  if (candidate !== "openapi-json") return undefined;
  const json = new OpenApiJsonIdentity();
  const format = json.write(prefix) && json.finish() ? candidate : null;
  return format === null ? undefined : { state: "recognized" as const, format };
};
