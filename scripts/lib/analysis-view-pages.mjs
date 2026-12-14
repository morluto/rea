import assert from "node:assert/strict";

/** Read a verifier's original view window even when delivery shortens pages. */
export async function collectAnalysisViewPages(view, readPage) {
  const rows = [];
  const pages = [];
  let request = view;
  for (;;) {
    const evidence = await readPage(request);
    const result = evidence.normalized_result;
    const first = pages[0]?.evidence.normalized_result ?? result;
    const { offset, limit } = result.view;
    const { coverage } = result;
    const pageRows = result.rows ?? result.items;

    assert.equal(offset, request.offset ?? 0);
    assert.equal(limit, request.limit ?? first.view.limit);
    assert.equal(result.parent_evidence_id, first.parent_evidence_id);
    assert.deepEqual(result.source_coverage, first.source_coverage);
    assert.equal(coverage.total, first.coverage.total);
    assert.ok(Array.isArray(pageRows));
    assert.equal(pageRows.length, coverage.examined);
    assert.ok(pageRows.length <= limit);

    pages.push({ view: request, evidence });
    for (const row of pageRows) rows.push(row);
    const remaining = limit - pageRows.length;
    const next = coverage.next_offset;
    assert.equal(coverage.exhausted, next === null);
    if (next !== null) {
      assert.ok(
        pageRows.length > 0,
        "Analysis view continuation made no progress",
      );
      assert.equal(next, offset + pageRows.length);
    }
    if (next === null || remaining === 0) {
      const expectedCount = Math.min(
        first.view.limit,
        Math.max(0, coverage.total - first.view.offset),
      );
      assert.equal(
        rows.length,
        expectedCount,
        "Incomplete analysis view window",
      );
      return {
        rows,
        pages,
        coverage: { ...coverage, examined: rows.length },
      };
    }
    request = { ...view, offset: next, limit: remaining };
  }
}
