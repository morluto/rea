import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateVerifiedPackageEnvelope,
  workflowPackageIdentity,
} from "./qualified-package-envelope.mjs";
import {
  readQualifiedNpmRelease,
  requireMatchingNpmRelease,
} from "./npm-release-state.mjs";

export async function prepareNpmPublication(request = fetch) {
  const { manifest, tarball } = await validateVerifiedPackageEnvelope({
    directory: ".cache/verified-package",
    ...(await workflowPackageIdentity()),
  });
  const expectedTag = manifest.packageVersion.split("+")[0].includes("-")
    ? "next"
    : "latest";
  if (manifest.releaseTag !== expectedTag)
    throw new Error("Verified package release tag mismatch");
  const published = await readQualifiedNpmRelease(
    manifest.packageVersion,
    manifest.releaseTag,
    request,
  );
  if (published.status === "published")
    await requireMatchingNpmRelease(
      tarball,
      manifest.packageVersion,
      published,
    );
  if (!process.env.GITHUB_OUTPUT)
    throw new Error("GITHUB_OUTPUT is required for publication intent");
  await appendFile(
    process.env.GITHUB_OUTPUT,
    `tag=${manifest.releaseTag}\npublished=${published.status === "published"}\n`,
  );
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await prepareNpmPublication();
