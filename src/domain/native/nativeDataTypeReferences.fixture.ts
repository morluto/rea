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
    complete: true,
  },
  limitations: ["Type discovery did not run."],
});
