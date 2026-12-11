import { ReaError } from "./errors.mjs";

export const BASES = Object.freeze([
  "owned", "licensed", "authorized-research", "interoperability", "preservation", "education-sample",
]);

/** Authorization gate: every analysis must state its lawful basis; it is recorded in the Evidence. */
export function resolveAuthorization({ basis, env = process.env } = {}) {
  const value = basis ?? env.REA_BASIS;
  if (!BASES.includes(value))
    throw new ReaError(
      "authorization_required",
      `No valid authorization basis (got ${JSON.stringify(value ?? null)}).`,
      `Pass --basis <${BASES.join("|")}> (MCP argument "basis") or set REA_BASIS. ` +
        "Analyze only software you own, are licensed to examine, or are otherwise authorized to analyze.",
    );
  return { basis: value, attested_by: "caller", note: "Caller-asserted; REA Core does not verify it." };
}
