import { importReferenceSource as importOwned } from "../../src/application/ReferenceSourceImport.js";
import type { ReferenceSourceImportOptions } from "../../src/application/ReferenceSourceImportTypes.js";
import { readReferenceSource as readOwned } from "../../src/reference/ReferenceSourceReader.js";
import type { ReferenceSourceReaderOptions } from "../../src/reference/ReferenceSourceReaderTypes.js";
import { withArtifactResourceScope } from "../fixtures/artifactInventory.js";

export const importReferenceSource = (options: ReferenceSourceImportOptions) =>
  withArtifactResourceScope((resources) => importOwned(options, resources));

export const readReferenceSource = (
  root: string,
  options: ReferenceSourceReaderOptions = {},
) =>
  withArtifactResourceScope((resources) => readOwned(root, resources, options));
