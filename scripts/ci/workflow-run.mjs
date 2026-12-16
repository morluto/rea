import { parseGitHubTimestamp } from "./github-api.mjs";

export const isGitHubId = (value) =>
  (typeof value === "string" || typeof value === "number") &&
  /^[1-9]\d*$/.test(String(value)) &&
  Number.isSafeInteger(Number(value));

/** Check the caller's age window against the original GitHub creation time. */
export function isRecent(createdAt, now, maxAgeMs) {
  const age = now - parseGitHubTimestamp(createdAt);
  return age >= 0 && age < maxAgeMs;
}

/** Keep the API path as evidence and parse its optional ref at the boundary. */
export function normalizeWorkflowRun(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("workflow_run_malformed");
  const match =
    typeof value.path === "string" && !/[\u0000-\u001f\u007f]/u.test(value.path)
      ? /^(\.github\/workflows\/[^/\\@\s]+\.ya?ml)(?:@([^\s]+))?$/u.exec(
          value.path,
        )
      : null;
  return {
    ...value,
    workflowPath: match ? { file: match[1], ref: match[2] ?? null } : null,
  };
}
