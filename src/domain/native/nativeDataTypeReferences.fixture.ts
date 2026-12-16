/** A two-function field query reply, as the Ghidra bridge returns it. */
export const sessionMaskReferences = () => ({
  type: { id: "/rea_caller_defined/session", name: "session", kind: "struct" },
  field: "mask",
  references: [
    {
      address: "0x401010",
      procedure: { name: "total", address: "0x401000" },
      access: "read",
      matched: "mask",
      source: "function-signature",
    },
    {
      address: "0x401110",
      procedure: { name: "reset", address: "0x401100" },
      access: "write",
      matched: "mask",
      source: "function-signature",
    },
  ],
  total_references: 2,
  next_cursor: null,
  coverage: {
    listing_searched: true,
    signature_functions: 2,
    discovery: "not-requested",
    candidate_functions: 2,
    functions_examined: 2,
    functions_skipped_budget: 0,
    functions_failed: 0,
    failed_functions: [],
    max_functions: 64,
    max_references: 10000,
    references_budget_reached: false,
    complete: true,
  },
  limitations: ["Type discovery did not run."],
});

/** A syntactically valid token for adapter tests; only the bridge validates its binding. */
export const TYPE_REFERENCE_CURSOR = `tr1:${"a".repeat(64)}:${"b".repeat(64)}:1`;

export const interruptedSessionMaskReferences = () => {
  const whole = sessionMaskReferences();
  return {
    kind: "native-type-reference-partial",
    operation: "find_native_type_references",
    type: whole.type,
    field: whole.field,
    references: whole.references.slice(0, 1),
    total_references: null,
    next_cursor: null,
    observed_references: 1,
    omitted_observed_references: 0,
    coverage: {
      stage: "decompilation",
      listing_searched: true,
      signature_functions: 2,
      candidate_functions: 2,
      functions_examined: 1,
      functions_skipped_budget: 0,
      functions_failed: 0,
      functions_unexamined: 1,
      failed_functions: [],
      max_functions: 64,
      max_references: 10000,
      references_budget_reached: false,
      complete: false,
    },
    limitations: ["The second candidate was not examined before cancellation."],
  };
};
