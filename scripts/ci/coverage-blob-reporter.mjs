import { zstdCompressSync } from "node:zlib";

import { ReportersMap } from "vitest/node";

export default class CoverageBlobReporter extends ReportersMap.blob {
  /** @param {unknown} coverage */
  onCoverage(coverage) {
    super.onCoverage(
      zstdCompressSync(JSON.stringify(coverage)).toString("base64"),
    );
  }
}
