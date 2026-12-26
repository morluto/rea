import assert from "node:assert/strict";

const NEGATIVE_REASONS = new Set(["not_in_procedure", "outside_segments"]);

export function assertFeatureTrace(trace, procedure) {
  assert.ok(
    trace.matches.some(
      ({ type, address }) =>
        type === "procedure" && address === procedure.address,
    ),
    "The trace omitted the selected procedure's match.",
  );
  assert.equal(typeof trace.truncated, "boolean");
  const matched = new Set(trace.matches.map(({ address }) => address));
  for (const reference of trace.references) {
    assert.ok(
      matched.has(reference.target_address),
      `A reference targets ${reference.target_address}, which is not a match.`,
    );
    const { containing_procedure: containing } = reference;
    if (containing.found)
      assert.equal(typeof containing.procedure.address, "string");
    else
      assert.ok(
        NEGATIVE_REASONS.has(containing.reason),
        `A reference from ${containing.query_address} has no containing procedure and an unknown reason: ${containing.reason}.`,
      );
  }
}

export async function findMappedNonFunction(strings, resolveAt) {
  for (const { address } of strings) {
    const resolved = await resolveAt(address);
    if (resolved.found) continue;
    assert.equal(
      resolved.reason,
      "not_in_procedure",
      `The listed string at ${address} resolved as ${resolved.reason}.`,
    );
    return address;
  }
  return undefined;
}
