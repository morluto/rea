import semver from "semver";
import { qualifiedPackageReleaseTag } from "./ci/qualified-package-envelope.mjs";

export function releaseNpmTag(version) {
  if (version === undefined || semver.valid(version) !== version)
    throw new Error("Expected an exact SemVer version.");
  return qualifiedPackageReleaseTag(version);
}
