import { isMap, parseDocument, type Document } from "yaml";
import { err, ok, type Result } from "./result.js";

export interface SkillManifestMetadata {
  readonly version: string | null;
  readonly toolCount: number | null;
  readonly hasToolCount: boolean;
  readonly hasCatalogDigest: boolean;
}

export class SkillManifestMetadataError extends Error {
  readonly _tag = "SkillManifestMetadataError" as const;
  constructor(
    message: string,
    readonly metadata: SkillManifestMetadata,
  ) {
    super(message);
  }
}

const emptyMetadata = (): SkillManifestMetadata => ({
  version: null,
  toolCount: null,
  hasToolCount: false,
  hasCatalogDigest: false,
});

const invalidManifest = (message: string, metadata = emptyMetadata()) =>
  err(new SkillManifestMetadataError(message, metadata));

/** The frontmatter range owns YAML; body examples never supply metadata. */
const readFrontmatter = (
  content: string,
): Result<
  {
    document: Document;
    body: string;
  },
  SkillManifestMetadataError
> => {
  const opening = /^---\r?\n/u.exec(content);
  if (opening === null)
    return invalidManifest("Skill manifest has no YAML frontmatter");
  const remainder = content.slice(opening[0].length);
  const closing = /^---(?:\r?\n|$)/mu.exec(remainder);
  if (closing === null)
    return invalidManifest("Skill manifest YAML frontmatter is unterminated");
  const document = parseDocument(remainder.slice(0, closing.index), {
    logLevel: "silent",
  });
  if (document.errors.length > 0)
    return invalidManifest(
      `Invalid skill YAML frontmatter: ${document.errors.map((error) => error.message).join("; ")}`,
    );
  if (document.warnings.length > 0)
    return invalidManifest(
      `Unsupported skill YAML frontmatter: ${document.warnings.map((warning) => warning.message).join("; ")}`,
    );
  if (!isMap(document.contents))
    return invalidManifest("Skill YAML frontmatter must be a mapping");
  return ok({
    document,
    body: remainder.slice(closing.index + closing[0].length),
  });
};

const isToolCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const metadataOf = (
  document: Document,
): Result<SkillManifestMetadata, SkillManifestMetadataError> => {
  const metadata = document.get("metadata", true);
  if (metadata === undefined) return ok(emptyMetadata());
  if (!isMap(metadata))
    return invalidManifest("Skill metadata must be a mapping");
  const version = document.getIn(["metadata", "version"]);
  const toolCount = document.getIn(["metadata", "tool_count"]);
  const facts: SkillManifestMetadata = {
    version: typeof version === "string" && version.length > 0 ? version : null,
    toolCount: isToolCount(toolCount) ? toolCount : null,
    hasToolCount: metadata.has("tool_count"),
    hasCatalogDigest: metadata.has("catalog_digest"),
  };
  const issues = [];
  if (metadata.has("version") && facts.version === null)
    issues.push("version must be a nonempty string");
  if (facts.hasToolCount && facts.toolCount === null)
    issues.push("tool_count must be a safe nonnegative integer");
  return issues.length === 0
    ? ok(facts)
    : invalidManifest(`Invalid skill metadata: ${issues.join("; ")}`, facts);
};

export const parseSkillManifestMetadata = (
  content: string,
): Result<SkillManifestMetadata, SkillManifestMetadataError> => {
  const frontmatter = readFrontmatter(content);
  return frontmatter.ok ? metadataOf(frontmatter.value.document) : frontmatter;
};

const readAuthoredSkillManifest = (content: string) => {
  const frontmatter = readFrontmatter(content);
  if (!frontmatter.ok) return frontmatter;
  const { document, body } = frontmatter.value;
  const metadata = metadataOf(document);
  if (!metadata.ok) return metadata;
  const { version, hasToolCount, hasCatalogDigest } = metadata.value;
  if (version === null)
    return invalidManifest("Missing authored skill version", metadata.value);
  if (hasToolCount || hasCatalogDigest)
    return invalidManifest(
      "Catalog metadata belongs in the generated skill, not the authored source",
      metadata.value,
    );
  const name = document.get("name");
  const description = document.get("description");
  if (
    typeof name !== "string" ||
    name.trim() === "" ||
    typeof description !== "string" ||
    description.trim() === ""
  )
    return invalidManifest(
      "An authored skill needs a nonempty name and description",
      metadata.value,
    );
  return ok({
    document,
    body,
    metadata: metadata.value,
    fields: { name, description, version },
  });
};

/** Read the validated fields shared by authored skill publishers. */
export const parseAuthoredSkillManifest = (content: string) => {
  const manifest = readAuthoredSkillManifest(content);
  return manifest.ok ? ok(manifest.value.fields) : manifest;
};

/** Update only authored YAML frontmatter, retaining the instruction body. */
export const addSkillManifestToolCount = (
  content: string,
  toolCount: number,
): Result<string, SkillManifestMetadataError> => {
  const manifest = readAuthoredSkillManifest(content);
  if (!manifest.ok) return manifest;
  const { document, body, metadata } = manifest.value;
  if (!isToolCount(toolCount))
    return invalidManifest(
      "Generated tool_count must be a safe nonnegative integer",
      metadata,
    );
  document.setIn(["metadata", "tool_count"], toolCount);
  return ok(`---\n${document.toString({ lineWidth: 0 })}---\n${body}`);
};
