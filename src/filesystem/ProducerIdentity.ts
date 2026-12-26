import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { PRODUCT_IDENTITY } from "../identity.js";

export type ProducerIdentity = ReleaseProducerIdentity &
  Readonly<{ sources_sha256: string }>;

export type ReleaseProducerIdentity = Readonly<{ rea_version: string }>;

const RELEASE_PRODUCER: ReleaseProducerIdentity = Object.freeze({
  rea_version: PRODUCT_IDENTITY.packageVersion,
});

export const releaseProducerIdentity = (): ReleaseProducerIdentity =>
  RELEASE_PRODUCER;

export const packagedSourcesDigest = (
  directory: URL,
  names: readonly string[],
): string => {
  const hash = createHash("sha256");
  for (const name of [...names].sort()) {
    const bytes = readFileSync(new URL(name, directory));
    hash.update(JSON.stringify([name, bytes.byteLength])).update(bytes);
  }
  return hash.digest("hex");
};

export const packagedProducerIdentity = (
  directory: URL,
  names: readonly string[],
): (() => ProducerIdentity) => {
  let identity: ProducerIdentity | undefined;
  return () =>
    (identity ??= Object.freeze({
      ...RELEASE_PRODUCER,
      sources_sha256: packagedSourcesDigest(directory, names),
    }));
};
