import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createGhReportingClient,
  parseGitHubTimestamp,
  validateRepository,
} from "./github-api.mjs";

import { isGitHubId } from "./workflow-run.mjs";

const OUTPUT_DIRECTORY = join(".cache", "ci-pr-health");
const PAGE_SIZE = 100;
const MAX_PULL_REQUEST_PAGES = 3;
const MAX_WORKFLOW_RUN_WINDOW_PAGES = 10;
const MAX_WORKFLOW_RUN_PAGES = 20;
const MAX_PULL_REQUEST_DETAILS = 40;
const MAX_CONCURRENT_PULL_REQUEST_DETAILS = 4;
const MAX_API_REQUESTS =
  MAX_PULL_REQUEST_PAGES + MAX_WORKFLOW_RUN_PAGES + MAX_PULL_REQUEST_DETAILS;
const HEAD_LOOKUP_BATCH_SIZE = 16;
const MAX_HEAD_LOOKUP_REQUESTS = 4;
const LOOKBACK_HOURS = 12;
const MAX_LOOKBACK_DAYS = 30;
const MAX_LOOKBACK_HOURS = MAX_LOOKBACK_DAYS * 24;
const MAX_TOTAL_TIME_MS = 60_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/iu;
const COMPLETED_CATEGORIES = new Map([
  ["failure", "completed_failure"],
  ["timed_out", "completed_failure"],
  ["cancelled", "completed_canceled"],
  ["success", "completed_success"],
]);

export async function collectPrCiHealth({
  repository,
  repositoryId,
  defaultBranch,
  lookbackDays,
  lookbackHours,
  now = Date.now(),
  apiRequest,
  apiHeadLookup,
}) {
  const identity = validateInputs({
    repository,
    repositoryId,
    defaultBranch,
    lookbackDays,
    lookbackHours,
    now,
  });
  const observedAt = new Date(now).toISOString();
  const cutoff = now - identity.lookbackHours * 60 * 60 * 1_000;
  const github = createGhReportingClient();
  const snapshot = await collectApiSnapshot({
    apiRequest: apiRequest ?? github.apiRequest,
    apiHeadLookup:
      apiHeadLookup === undefined && apiRequest === undefined
        ? github.apiHeadLookup
        : apiHeadLookup,
    identity,
    cutoff,
  });
  const classified = classifyPullRequests(snapshot);
  const { pulls, runs, budget } = snapshot;
  const errors = [
    pulls.error,
    runs.error,
    ...snapshot.headErrors,
    ...snapshot.detailsErrors,
  ].filter(Boolean);
  return {
    schemaVersion: 1,
    observedAt,
    repository: identity.repository,
    repositoryId: identity.repositoryId,
    defaultBranch: identity.defaultBranch,
    lookbackDays: identity.lookbackDays,
    lookbackHours: identity.lookbackHours,
    scan: {
      status:
        errors.length === 0 && pulls.complete && runs.complete
          ? "complete"
          : "partial",
      cutoff: new Date(cutoff).toISOString(),
      pullRequestPages: pulls.pages,
      workflowRunPages: runs.pages,
      pullRequestInventoryComplete: pulls.complete,
      workflowRunInventoryComplete: runs.complete,
      pullRequestDetailsFetched: snapshot.detailsFetched,
      pullRequestDetailsLimit: MAX_PULL_REQUEST_DETAILS,
      apiRequests: budget.requests,
      apiRequestLimit: MAX_API_REQUESTS + MAX_HEAD_LOOKUP_REQUESTS,
      errors,
    },
    counts: countCategories(classified),
    pullRequests: classified,
  };
}

async function collectApiSnapshot({
  apiRequest,
  apiHeadLookup,
  identity,
  cutoff,
}) {
  const budget = {
    requests: 0,
    startedAt: Date.now(),
    limitMs: MAX_TOTAL_TIME_MS,
  };
  const request = async (read) => {
    if (budget.requests >= MAX_API_REQUESTS + MAX_HEAD_LOOKUP_REQUESTS)
      throw new Error("lookup_request_budget_exhausted");
    if (Date.now() - budget.startedAt >= budget.limitMs)
      throw new Error("lookup_time_budget_exhausted");
    budget.requests += 1;
    return await read(budget);
  };
  const requestGet = (endpoint) =>
    request((budget) => apiRequest("GET", endpoint, budget));
  const pulls = await listOpenPullRequests({
    requestGet,
    identity,
  });
  const candidates = pulls.items
    .filter(
      ({ pull, createdAtMs }) =>
        !pull.draft &&
        createdAtMs >= cutoff &&
        pull.base.ref === identity.defaultBranch &&
        (identity.repositoryId === null ||
          pull.base.repositoryId === identity.repositoryId),
    )
    .map(({ pull }) => pull);
  const runs = await listRecentWorkflowRuns({
    requestGet,
    identity,
    cutoff,
  });

  const unresolved = candidates.filter(needsMergeability);
  const batchDetails =
    pulls.complete && unresolved.length > MAX_PULL_REQUEST_DETAILS;
  const headLookup =
    apiHeadLookup && (batchDetails || (!pulls.complete && runs.complete))
      ? await queryHeadDetails({
          candidates: batchDetails
            ? unresolved
            : unresolvedRunHeads(candidates, runs.items),
          proveRunHeads: !batchDetails,
          additionalDetails:
            !pulls.complete && unresolved.length > MAX_PULL_REQUEST_DETAILS
              ? unresolved
              : [],
          identity,
          request,
          apiHeadLookup,
        })
      : { proven: new Set(), errors: [] };
  const detailResult = await resolveMergeability({
    candidates,
    requestGet,
    identity,
    lookupPending:
      apiHeadLookup && pulls.complete && !batchDetails
        ? (pending) =>
            queryHeadDetails({
              candidates: pending,
              proveRunHeads: false,
              identity,
              request,
              apiHeadLookup,
            })
        : undefined,
  });
  return {
    budget,
    pulls,
    runs,
    candidates,
    provenRunHeads: headLookup.proven,
    headErrors: headLookup.errors,
    detailsFetched: detailResult.fetched,
    detailsErrors: detailResult.errors,
  };
}

function unresolvedRunHeads(candidates, runs) {
  const runsByHead = new Map();
  for (const row of runs) {
    const { run } = row;
    if (
      run.event !== "pull_request" ||
      positiveInteger(run.head_repository?.id) === null ||
      typeof run.head_branch !== "string" ||
      !isSha(run.head_sha)
    )
      continue;
    const key = runHeadKey(
      run.head_repository.id,
      run.head_branch,
      run.head_sha.toLowerCase(),
    );
    const group = runsByHead.get(key) ?? [];
    group.push(row);
    runsByHead.set(key, group);
  }
  return candidates.filter((pull) => {
    if (!pull.identityValid) return false;
    const key = runHeadKey(
      pull.head.repositoryId,
      pull.head.ref,
      pull.head.sha,
    );
    return (runsByHead.get(key) ?? []).some(
      ({ run, associations }) =>
        matchExplicitPullAssociation(run, pull, associations) === "absent",
    );
  });
}

async function queryHeadDetails({
  candidates,
  proveRunHeads,
  additionalDetails = [],
  identity,
  request,
  apiHeadLookup,
}) {
  const byRef = new Map();
  const add = (pull) => {
    const group = byRef.get(pull.head.ref) ?? [];
    group.push(pull);
    byRef.set(pull.head.ref, group);
  };
  const prioritized = new Set(candidates);
  for (const pull of candidates) add(pull);
  const proofRefs = byRef.size;
  for (const pull of additionalDetails) if (!prioritized.has(pull)) add(pull);
  const refs = [...byRef.keys()];
  const limit = MAX_HEAD_LOOKUP_REQUESTS * HEAD_LOOKUP_BATCH_SIZE;
  const proven = new Set();
  const errors = new Set();
  if (proveRunHeads && proofRefs > limit)
    errors.add("pull_request_head_lookup_budget_exhausted");
  for (
    let index = 0;
    index < Math.min(refs.length, limit);
    index += HEAD_LOOKUP_BATCH_SIZE
  ) {
    const batch = refs.slice(index, index + HEAD_LOOKUP_BATCH_SIZE);
    try {
      const response = await request((budget) =>
        apiHeadLookup(identity.repository, batch, budget),
      );
      const repository = response?.data?.repository;
      const repositoryId = positiveInteger(repository?.databaseId);
      if (
        response?.errors?.length ||
        !isRecord(repository) ||
        repositoryId === null ||
        (identity.repositoryId !== null &&
          repositoryId !== identity.repositoryId)
      ) {
        errors.add("pull_request_head_lookup_malformed");
        continue;
      }
      for (const [offset, ref] of batch.entries()) {
        const connection = repository[`head${offset}`];
        if (!isCompleteHeadConnection(connection, ref)) {
          errors.add("pull_request_head_lookup_incomplete");
          continue;
        }
        for (const pull of byRef.get(ref)) {
          const matches = connection.nodes.filter(
            (node) =>
              positiveInteger(node.headRepository.databaseId) ===
              pull.head.repositoryId,
          );
          if (matches.length !== 1) continue;
          const [match] = matches;
          if (
            repositoryId === pull.base.repositoryId &&
            match.number === pull.number &&
            match.headRefOid.toLowerCase() === pull.head.sha &&
            match.isDraft === false &&
            match.baseRefName === pull.base.ref
          ) {
            if (proveRunHeads && prioritized.has(pull)) proven.add(pull.number);
            if (pull.mergeable === undefined) {
              if (match.mergeable === "MERGEABLE") pull.mergeable = true;
              else if (match.mergeable === "CONFLICTING")
                pull.mergeable = false;
            }
          }
        }
      }
    } catch (cause) {
      const error = safeErrorCode(cause);
      errors.add(error);
      if (error === "lookup_time_budget_exhausted") break;
    }
  }
  return { proven, errors: [...errors] };
}

function isCompleteHeadConnection(connection, ref) {
  return (
    Array.isArray(connection?.nodes) &&
    connection.pageInfo?.hasNextPage === false &&
    connection.totalCount === connection.nodes.length &&
    new Set(connection.nodes.map((node) => node?.number)).size ===
      connection.nodes.length &&
    connection.nodes.every(
      (node) =>
        node?.state === "OPEN" &&
        positiveInteger(node.number) === node.number &&
        node.headRefName === ref &&
        isSha(node.headRefOid) &&
        positiveInteger(node.headRepository?.databaseId) !== null &&
        typeof node.isDraft === "boolean" &&
        typeof node.baseRefName === "string",
    )
  );
}

function runHeadKey(repositoryId, ref, sha) {
  return JSON.stringify([repositoryId, ref, sha]);
}

function classifyPullRequests(snapshot) {
  const { candidates, pulls, runs, provenRunHeads } = snapshot;
  const identityCounts = countHeadIdentities(
    pulls.items.map(({ pull }) => pull),
  );
  const byNumber = new Map();
  const byHead = new Map();
  const append = (map, key, index) => {
    const group = map.get(key) ?? [];
    group.push(index);
    map.set(key, group);
  };
  for (const [index, { run, associations }] of runs.items.entries()) {
    if (run.event !== "pull_request") continue;
    if (associations.byNumber.size > 0) {
      for (const number of associations.byNumber.keys())
        append(byNumber, number, index);
    } else if (
      typeof run.head_branch === "string" &&
      typeof run.head_repository?.id === "number"
    ) {
      append(
        byHead,
        headIdentityKey(run.head_repository.id, run.head_branch),
        index,
      );
    }
  }
  return candidates.map((pull) => {
    const relevant = [];
    const ambiguousRuns = [];
    const explicit = byNumber.get(pull.number) ?? [];
    const fallback =
      byHead.get(headIdentityKey(pull.head.repositoryId, pull.head.ref)) ?? [];
    for (const index of [...explicit, ...fallback].sort((a, b) => a - b)) {
      const { run, associations } = runs.items[index];
      const match = matchRunWithPullAssociations(
        {
          run,
          pull,
          identityCounts,
          inventoryComplete: pulls.complete,
          headUniquenessProven: provenRunHeads.has(pull.number),
        },
        associations,
      );
      if (match.kind === "match") relevant.push({ run, basis: match.basis });
      if (match.kind === "ambiguous")
        ambiguousRuns.push({ run, basis: "ambiguous_head_identity" });
    }
    return {
      ...pull,
      ci: classifyPrCi({
        pull,
        runs: relevant,
        runsComplete: runs.complete,
        pullRequestInventoryComplete: pulls.complete,
        ambiguousRuns,
      }),
    };
  });
}

function needsMergeability(pull) {
  return pull.identityValid && pull.mergeable === undefined;
}

async function resolveMergeability({
  candidates,
  requestGet,
  identity,
  lookupPending,
}) {
  const pending = [];
  const unresolved = candidates.filter(needsMergeability);
  const selected = unresolved.slice(0, MAX_PULL_REQUEST_DETAILS);
  const lookups = [];
  for (
    let start = 0;
    start < selected.length;
    start += MAX_CONCURRENT_PULL_REQUEST_DETAILS
  ) {
    const batch = selected.slice(
      start,
      start + MAX_CONCURRENT_PULL_REQUEST_DETAILS,
    );
    lookups.push(
      ...(await Promise.all(
        batch.map(async (pull) => ({
          pull,
          result: await getPullRequestDetails({ requestGet, identity, pull }),
        })),
      )),
    );
  }
  const errors = new Set();
  for (const { pull, result } of lookups) {
    if (result.error !== null) {
      errors.add(result.error);
      continue;
    }
    const { detail } = result;
    if (detail.closed || detail.draft) {
      pull.eligibilityChangedDuringScan = true;
      errors.add("pull_request_eligibility_changed_during_scan");
      continue;
    }
    const identityChanged =
      detail.head.sha !== pull.head.sha ||
      detail.head.ref !== pull.head.ref ||
      detail.head.repositoryId !== pull.head.repositoryId ||
      detail.base.ref !== pull.base.ref ||
      detail.base.repositoryId !== pull.base.repositoryId;
    if (identityChanged) {
      pull.identityValid = false;
      pull.identityChangedDuringScan = true;
      errors.add("pull_request_identity_changed_during_scan");
    } else {
      pull.mergeable = detail.mergeable;
      pull.detailFetched = true;
      if (detail.pending) pending.push(pull);
      else if (detail.mergeable === undefined)
        errors.add("pull_request_mergeability_unknown");
    }
  }
  if (lookupPending && pending.length) {
    const lookup = await lookupPending(pending);
    for (const error of lookup.errors) errors.add(error);
  }
  if (pending.some(needsMergeability))
    errors.add("pull_request_mergeability_unknown");
  if (unresolved.length > selected.length)
    errors.add("pull_request_mergeability_lookup_budget_exhausted");
  return { fetched: selected.length, errors: [...errors] };
}

function countCategories(pulls) {
  const categories = [
    "missing",
    "startup_failure",
    "queued_pending_executing",
    "approval_required",
    "completed_success",
    "completed_failure",
    "completed_canceled",
    "completed_other",
    "merge_conflict",
    "unknown",
    "deferred",
  ];
  return Object.fromEntries(
    categories.map((category) => [
      category,
      pulls.filter(({ ci }) => ci.category === category).length,
    ]),
  );
}

export function classifyPrCi({
  pull,
  runs,
  runsComplete,
  pullRequestInventoryComplete,
  ambiguousRuns,
}) {
  if (!pull.identityValid)
    return result("unknown", "pull_request_head_identity_invalid", []);
  const evidence = [...runs, ...ambiguousRuns];
  if (pull.eligibilityChangedDuringScan)
    return result(
      "unknown",
      "pull_request_eligibility_changed_during_scan",
      evidence,
    );
  if (pull.mergeable === false)
    return result("merge_conflict", "github_reports_merge_conflict", evidence);
  if (!runsComplete)
    return result(
      evidence.length > 0 ? "unknown" : "deferred",
      evidence.length > 0
        ? "workflow_run_inventory_incomplete"
        : "lookup_inventory_incomplete",
      evidence,
    );
  const selection = newestRun(runs);
  if (!selection.known)
    return result("unknown", "workflow_run_order_unknown", evidence);
  const latest = selection.latest;
  if (
    ambiguousRuns.some((candidate) => {
      const order = latest ? compareRunEvidence(candidate, latest) : null;
      return order === null || order >= 0;
    })
  )
    return result("unknown", "workflow_run_identity_ambiguous", evidence);
  if (latest !== undefined) {
    const run = latest.run;
    if (run.conclusion === "startup_failure")
      return result("startup_failure", "workflow_startup_failure", evidence);
    if (run.status === "waiting" || run.conclusion === "action_required")
      return result(
        "approval_required",
        "workflow_waiting_for_approval_or_gate",
        evidence,
      );
    if (["queued", "requested", "pending", "in_progress"].includes(run.status))
      return result(
        "queued_pending_executing",
        `workflow_${run.status}`,
        evidence,
      );
    if (run.status === "completed")
      return result(
        COMPLETED_CATEGORIES.get(run.conclusion) ?? "completed_other",
        run.conclusion === "success"
          ? "workflow_succeeded"
          : `workflow_${run.conclusion ?? "unknown_conclusion"}`,
        evidence,
      );
    return result("unknown", "workflow_status_unrecognized", evidence);
  }
  if (!pullRequestInventoryComplete)
    return result("deferred", "lookup_inventory_incomplete", []);
  if (pull.mergeable !== true)
    return result("unknown", "pull_request_mergeability_unknown", []);
  return result("missing", "no_pull_request_event_run_for_current_head", []);
}

export function matchRunToPullRequest(input) {
  return matchRunWithPullAssociations(
    input,
    parseRunPullAssociations(input.run?.pull_requests),
  );
}

function matchRunWithPullAssociations(
  {
    run,
    pull,
    identityCounts,
    inventoryComplete = true,
    headUniquenessProven = false,
  },
  associations,
) {
  if (run?.event !== "pull_request") return { kind: "none" };
  if (!pull.identityValid || !isRecord(run)) return { kind: "none" };
  const association = matchExplicitPullAssociation(run, pull, associations);
  if (association === "match")
    return { kind: "match", basis: "event_pr_number_and_head_sha" };
  if (association === "ambiguous") return { kind: "ambiguous" };
  if (association === "other" || !sameHeadRepositoryAndRef(run, pull))
    return { kind: "none" };
  if (
    !headUniquenessProven &&
    !uniqueHeadRepositoryAndRef(pull, identityCounts, inventoryComplete)
  )
    return { kind: "ambiguous" };
  if (isSha(run.head_sha) && run.head_sha.toLowerCase() === pull.head.sha) {
    if (association === "malformed_repository") return { kind: "ambiguous" };
    return { kind: "match", basis: "event_unique_head_ref_and_repository_id" };
  }
  return { kind: "none" };
}

function parseRunPullAssociations(rawAssociations) {
  const byNumber = new Map();
  const unidentified = [];
  for (const item of Array.isArray(rawAssociations) ? rawAssociations : []) {
    const number =
      isRecord(item) && Number.isSafeInteger(item.number) && item.number > 0
        ? item.number
        : null;
    const sha = item?.head?.sha;
    const association = {
      headSha: isSha(sha)
        ? sha.toLowerCase()
        : typeof sha === "string"
          ? "malformed"
          : null,
      headRepositoryId: parseAssociatedRepositoryId(item?.head?.repo?.id),
      baseRepositoryId: parseAssociatedRepositoryId(item?.base?.repo?.id),
      headRef: typeof item?.head?.ref === "string" ? item.head.ref : null,
      baseRef: typeof item?.base?.ref === "string" ? item.base.ref : null,
    };
    if (number === null) {
      unidentified.push(association);
    } else {
      const group = byNumber.get(number) ?? [];
      group.push(association);
      byNumber.set(number, group);
    }
  }
  return { byNumber, unidentified };
}

function conflictsWithPull(association, pull) {
  const { headSha, headRef, baseRef, headRepositoryId, baseRepositoryId } =
    association;
  return (
    (headSha !== null &&
      headSha !== "malformed" &&
      headSha !== pull.head.sha) ||
    (headRef !== null && headRef !== pull.head.ref) ||
    (baseRef !== null && baseRef !== pull.base.ref) ||
    (typeof headRepositoryId === "number" &&
      headRepositoryId !== pull.head.repositoryId) ||
    (typeof baseRepositoryId === "number" &&
      baseRepositoryId !== pull.base.repositoryId)
  );
}

function matchExplicitPullAssociation(run, pull, { byNumber, unidentified }) {
  if (byNumber.size === 0) {
    if (!sameHeadRepositoryAndRef(run, pull)) return "other";
    if (
      parseGitHubTimestamp(run.created_at) <
      parseGitHubTimestamp(pull.createdAt)
    )
      return "other";
    if (unidentified.length === 0) return "absent";
    return unidentified.some((item) => !conflictsWithPull(item, pull))
      ? "ambiguous"
      : "other";
  }
  const matching = byNumber.get(pull.number);
  if (matching === undefined) return "other";
  if (matching.length > 1) return "ambiguous";
  const [association] = matching;
  if (conflictsWithPull(association, pull)) return "other";
  const { headSha, headRepositoryId, baseRepositoryId } = association;
  const malformedRepository =
    headRepositoryId === "malformed" || baseRepositoryId === "malformed";
  if (headSha === null)
    return malformedRepository ? "malformed_repository" : "absent";
  if (headSha === "malformed") return "other";
  const runHeadRepositoryId = positiveInteger(run.head_repository?.id);
  if (headRepositoryId === null || runHeadRepositoryId === null)
    return "ambiguous";
  if (runHeadRepositoryId !== pull.head.repositoryId) return "other";
  return malformedRepository ? "ambiguous" : "match";
}

function parseAssociatedRepositoryId(rawId) {
  return rawId == null ? null : (positiveInteger(rawId) ?? "malformed");
}

function sameHeadRepositoryAndRef(run, pull) {
  return (
    run.head_branch === pull.head.ref &&
    run.head_repository?.id === pull.head.repositoryId
  );
}

function uniqueHeadRepositoryAndRef(pull, identityCounts, inventoryComplete) {
  if (!inventoryComplete) return false;
  const key = headIdentityKey(pull.head.repositoryId, pull.head.ref);
  const unknownRepositoryKey = headIdentityKey(null, pull.head.ref);
  return (
    identityCounts.get(key) === 1 &&
    (identityCounts.get(unknownRepositoryKey) ?? 0) === 0
  );
}

function normalizePullRequest(raw, identity) {
  const number = positiveInteger(raw?.number);
  const base = normalizeBase(raw?.base);
  const head = normalizeHead(raw?.head);
  const draft = raw?.draft === true;
  return {
    number,
    draft,
    createdAt: typeof raw?.created_at === "string" ? raw.created_at : null,
    url: typeof raw?.html_url === "string" ? raw.html_url : null,
    base,
    head,
    mergeable: typeof raw?.mergeable === "boolean" ? raw.mergeable : undefined,
    identityValid: hasValidPullIdentity({ raw, identity, number, base, head }),
  };
}

function normalizeBase(raw) {
  return {
    ref: typeof raw?.ref === "string" ? raw.ref : null,
    repositoryId: positiveInteger(raw?.repo?.id),
  };
}

function normalizeHead(raw) {
  return {
    repositoryId: positiveInteger(raw?.repo?.id),
    repository:
      typeof raw?.repo?.full_name === "string" ? raw.repo.full_name : null,
    ref: typeof raw?.ref === "string" ? raw.ref : null,
    sha: isSha(raw?.sha) ? raw.sha.toLowerCase() : null,
  };
}

function hasValidPullIdentity({ raw, identity, number, base, head }) {
  return (
    number !== null &&
    typeof raw?.draft === "boolean" &&
    base.ref === identity.defaultBranch &&
    (identity.repositoryId === null ||
      base.repositoryId === identity.repositoryId) &&
    head.repositoryId !== null &&
    head.sha !== null &&
    head.ref !== null
  );
}

function countHeadIdentities(pulls) {
  const counts = new Map();
  for (const pull of pulls) {
    if (typeof pull.head.ref !== "string") continue;
    const key = headIdentityKey(pull.head.repositoryId, pull.head.ref);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function headIdentityKey(repositoryId, ref) {
  return `${String(repositoryId)}\u0000${ref}`;
}

function newestRun(runs) {
  let latest = runs[0];
  for (const candidate of runs) {
    if (latest && (compareRunEvidence(candidate, latest) ?? 0) > 0)
      latest = candidate;
  }
  const known = runs.every((candidate) => {
    if (candidate === latest) return true;
    const order = compareRunEvidence(candidate, latest);
    return order !== null && order <= 0;
  });
  return { known, latest };
}

function compareRunEvidence(left, right) {
  const leftRun = left.run;
  const rightRun = right.run;
  const id = positiveInteger(leftRun.id);
  if (id !== null && id === positiveInteger(rightRun.id)) {
    const leftAttempt = positiveInteger(leftRun.run_attempt);
    const rightAttempt = positiveInteger(rightRun.run_attempt);
    if (leftAttempt === null || rightAttempt === null) return null;
    if (leftAttempt !== rightAttempt) return leftAttempt - rightAttempt;
    return leftRun.status === rightRun.status &&
      leftRun.conclusion === rightRun.conclusion
      ? 0
      : null;
  }
  const time = attemptTime(leftRun) - attemptTime(rightRun);
  return Number.isFinite(time) && time !== 0 ? time : null;
}

function attemptTime(run) {
  const attempt = positiveInteger(run.run_attempt);
  const created = parseGitHubTimestamp(run.created_at);
  if (attempt === 1) return created;
  if (attempt === null || !["in_progress", "completed"].includes(run.status))
    return NaN;
  const started = parseGitHubTimestamp(run.run_started_at);
  return started > created ? started : NaN;
}

function result(category, reason, runs) {
  return {
    category,
    reason,
    runs: runs.map(({ run, basis }) => ({
      id: positiveInteger(run.id),
      attempt: positiveInteger(run.run_attempt),
      status: typeof run.status === "string" ? run.status : null,
      conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
      headSha: isSha(run.head_sha) ? run.head_sha.toLowerCase() : null,
      createdAt: typeof run.created_at === "string" ? run.created_at : null,
      startedAt:
        typeof run.run_started_at === "string" ? run.run_started_at : null,
      url: typeof run.html_url === "string" ? run.html_url : null,
      identityBasis: basis,
    })),
  };
}

async function listPages(
  limit,
  readRows,
  parseRows,
  reachedTotal = () => false,
) {
  const items = [];
  let pages = 0;
  for (let page = 1; page <= limit; page += 1) {
    try {
      const rows = await readRows(page);
      pages += 1;
      items.push(...parseRows(rows, page));
      if (rows.length < PAGE_SIZE || reachedTotal(items.length))
        return { items, pages, complete: true, error: null };
    } catch (cause) {
      return { items, pages, complete: false, error: safeErrorCode(cause) };
    }
  }
  return { items, pages, complete: false, error: null };
}

async function listOpenPullRequests({ requestGet, identity }) {
  let completeDates = true;
  const seen = new Set();
  const repeated = new Set();
  const inventory = await listPages(
    MAX_PULL_REQUEST_PAGES,
    async (page) => {
      const response = await requestGet(
        `repos/${identity.repository}/pulls?state=open&sort=created&direction=desc&per_page=${PAGE_SIZE}&page=${page}`,
      );
      if (!Array.isArray(response))
        throw new Error("pull_request_page_malformed");
      return response;
    },
    (rows) =>
      rows.map((raw) => {
        const pull = normalizePullRequest(raw, identity);
        if (pull.number !== null) {
          if (seen.has(pull.number)) repeated.add(pull.number);
          else seen.add(pull.number);
        }
        const createdAtMs = parseGitHubTimestamp(pull.createdAt);
        if (!Number.isFinite(createdAtMs)) completeDates = false;
        return { pull, createdAtMs };
      }),
  );
  return completeDates && repeated.size === 0
    ? inventory
    : {
        ...inventory,
        // A repeated number can carry conflicting snapshots of the same PR.
        items: inventory.items.filter(({ pull }) => !repeated.has(pull.number)),
        complete: false,
        error: inventory.error ?? "pull_request_page_malformed",
      };
}

async function listRecentWorkflowRuns({ requestGet, identity, cutoff }) {
  let requests = 0;
  const requestPage = (endpoint) => {
    if (requests >= MAX_WORKFLOW_RUN_PAGES)
      throw new Error("lookup_request_budget_exhausted");
    requests += 1;
    return requestGet(endpoint);
  };
  const scan = async (start, end) => {
    const first = await listWorkflowRunWindow({
      requestPage,
      identity,
      start,
      end,
    });
    if (first.split === undefined) return first;

    const { through, count } = first.split;
    const midpoint = Math.floor((start + through) / 2);
    const oldest = Math.min(
      ...first.items.map(({ run }) => parseGitHubTimestamp(run.created_at)),
    );
    const remainingFits =
      count - first.items.length <= MAX_WORKFLOW_RUN_WINDOW_PAGES * PAGE_SIZE;
    const boundary =
      remainingFits && oldest > midpoint && oldest < through
        ? oldest - 1
        : midpoint;
    const recent = await scan(boundary + 1, through);
    const earlier = await scan(start, boundary);
    const rows = [...recent.items, ...earlier.items];
    const known = new Map(
      rows.map((row) => [positiveInteger(row.run.id), row]),
    );
    const complete =
      recent.complete &&
      earlier.complete &&
      known.size === rows.length &&
      known.size === count &&
      !known.has(null) &&
      first.items.every(
        ({ run }) =>
          known.get(positiveInteger(run.id))?.run.created_at === run.created_at,
      );
    return {
      items: complete
        ? rows
        : [
            ...rows,
            ...first.items.filter(
              ({ run }) => !known.has(positiveInteger(run.id)),
            ),
          ],
      pages: first.pages + recent.pages + earlier.pages,
      complete,
      error: complete
        ? null
        : (recent.error ??
          earlier.error ??
          "workflow_run_inventory_incomplete"),
    };
  };
  return scan(cutoff, undefined);
}

async function listWorkflowRunWindow({ requestPage, identity, start, end }) {
  const cutoffIso = new Date(start).toISOString();
  let created = encodeURIComponent(
    end === undefined
      ? `>=${cutoffIso}`
      : `${cutoffIso}..${new Date(end).toISOString()}`,
  );
  let expected;
  let countError;
  let split;
  const inventory = await listPages(
    MAX_WORKFLOW_RUN_WINDOW_PAGES,
    async (page) => {
      const response = await requestPage(
        `repos/${identity.repository}/actions/workflows/ci.yml/runs?event=pull_request&created=${created}&per_page=${PAGE_SIZE}&page=${page}`,
      );
      if (!isRecord(response) || !Array.isArray(response.workflow_runs))
        throw new Error("workflow_run_page_malformed");
      const count = response.total_count;
      if (count !== undefined) {
        if (
          typeof count !== "number" ||
          !Number.isSafeInteger(count) ||
          count < 0
        ) {
          countError ??= "workflow_run_page_malformed";
        } else {
          expected ??= count;
          if (expected !== count)
            countError ??= "workflow_run_inventory_incomplete";
        }
      }
      if (end !== undefined && count === undefined)
        countError ??= "workflow_run_page_malformed";
      return response.workflow_runs;
    },
    (rows, page) => {
      let runs = rows;
      if (end === undefined) {
        if (!rows.every(isRecord))
          throw new Error("workflow_run_page_malformed");
      } else {
        runs = rows.filter((run) => {
          const time = parseGitHubTimestamp(run?.created_at);
          return (
            isRecord(run) &&
            Number.isFinite(time) &&
            time >= start &&
            time <= end
          );
        });
        if (runs.length !== rows.length)
          countError ??= "workflow_run_page_malformed";
      }
      if (
        page === 1 &&
        countError === undefined &&
        expected !== undefined &&
        runs.length === PAGE_SIZE
      ) {
        const newestCreatedAt = Math.max(
          ...runs.map((run) => parseGitHubTimestamp(run.created_at)),
        );
        const through = end ?? newestCreatedAt;
        if (
          expected > MAX_WORKFLOW_RUN_WINDOW_PAGES * PAGE_SIZE &&
          Number.isFinite(through) &&
          through > start
        )
          split = { through, count: expected };
        else if (
          end === undefined &&
          Number.isFinite(newestCreatedAt) &&
          newestCreatedAt >= start
        )
          created = encodeURIComponent(
            `${cutoffIso}..${new Date(newestCreatedAt).toISOString()}`,
          );
      }
      return runs.map((run) => ({
        run,
        associations: parseRunPullAssociations(run.pull_requests),
      }));
    },
    (size) =>
      split !== undefined || (countError === undefined && size === expected),
  );
  if (split !== undefined) return { ...inventory, complete: false, split };
  if (countError !== undefined)
    return {
      ...inventory,
      complete: false,
      error: inventory.error ?? countError,
    };
  if (!inventory.complete || expected === undefined) return inventory;
  const ids = new Set(
    inventory.items.map(({ run }) => positiveInteger(run.id)),
  );
  return ids.has(null) || ids.size !== expected
    ? {
        ...inventory,
        complete: false,
        error: "workflow_run_inventory_incomplete",
      }
    : inventory;
}

async function getPullRequestDetails({ requestGet, identity, pull }) {
  if (pull.number === null)
    return { detail: null, error: "pull_request_detail_identity_missing" };
  try {
    const response = await requestGet(
      `repos/${identity.repository}/pulls/${pull.number}`,
    );
    if (!isRecord(response))
      return { detail: null, error: "pull_request_detail_malformed" };
    return {
      detail: {
        pending: response.mergeable === null,
        closed: response.state === "closed",
        draft: response.draft === true,
        mergeable:
          typeof response.mergeable === "boolean"
            ? response.mergeable
            : undefined,
        head: normalizeHead(response.head),
        base: normalizeBase(response.base),
      },
      error: null,
    };
  } catch (cause) {
    return { detail: null, error: safeErrorCode(cause) };
  }
}

function validateInputs({
  repository,
  repositoryId,
  defaultBranch,
  lookbackDays,
  lookbackHours,
  now,
}) {
  validateRepository(repository);
  if (
    typeof defaultBranch !== "string" ||
    defaultBranch.length === 0 ||
    /[\r\n]/u.test(defaultBranch)
  )
    throw new Error("CI_DEFAULT_BRANCH must be a nonempty branch name");
  let parsedRepositoryId = null;
  if (
    repositoryId !== undefined &&
    repositoryId !== null &&
    repositoryId !== ""
  ) {
    parsedRepositoryId = positiveInteger(repositoryId);
    if (parsedRepositoryId === null)
      throw new Error("CI_REPOSITORY_ID must be a positive safe integer");
  }
  for (const [name, value, max] of [
    ["lookbackDays", lookbackDays, MAX_LOOKBACK_DAYS],
    ["lookbackHours", lookbackHours, MAX_LOOKBACK_HOURS],
  ]) {
    if (
      value !== undefined &&
      (!Number.isInteger(value) || value < 1 || value > max)
    )
      throw new Error(`${name} must be an integer from 1 to ${String(max)}`);
  }
  const resolvedHours =
    lookbackHours ??
    (lookbackDays !== undefined ? lookbackDays * 24 : LOOKBACK_HOURS);
  if (!Number.isFinite(now)) throw new Error("now must be a finite timestamp");
  return {
    repository,
    repositoryId: parsedRepositoryId,
    defaultBranch,
    lookbackDays: resolvedHours / 24,
    lookbackHours: resolvedHours,
  };
}

function positiveInteger(value) {
  return isGitHubId(value) ? Number(value) : null;
}

function isSha(value) {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeErrorCode(cause) {
  if (cause?.message === "lookup_time_budget_exhausted")
    return "lookup_time_budget_exhausted";
  if (cause?.message === "lookup_request_budget_exhausted")
    return "lookup_request_budget_exhausted";
  if (
    cause?.message === "github_api_malformed_json" ||
    cause?.message === "github_api_rate_limited"
  )
    return cause.message;
  if (cause?.message?.endsWith("_malformed")) return cause.message;
  if (cause?.code === "ETIMEDOUT" || cause?.killed) return "github_api_timeout";
  return "github_api_request_failed";
}

export async function writePrCiHealthReport(
  report,
  outputDirectory = OUTPUT_DIRECTORY,
) {
  const jsonPath = join(outputDirectory, "report.json");
  const markdownPath = join(outputDirectory, "summary.md");
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(markdownPath, renderMarkdownSummary(report), "utf8");
  return { jsonPath, markdownPath };
}

function renderMarkdownSummary(report) {
  const rows = report.pullRequests.map(
    (pull) =>
      `| #${String(pull.number ?? "?")} | ${escapeCell(pull.head.repository ?? "unknown")} | ${escapeCell(pull.head.ref ?? "unknown")} | \`${pull.head.sha ?? "unknown"}\` | ${pull.ci.category} | ${escapeCell(pull.ci.reason)} |`,
  );
  return [
    "# Pull request CI health snapshot",
    "",
    `Observed ${report.observedAt} for \`${report.repository}\`, target branch \`${escapeCell(report.defaultBranch)}\`; recent window ${String(report.lookbackHours ?? report.lookbackDays * 24)} hours. Scan: **${report.scan.status}**.`,
    "",
    "This is read-only point-in-time telemetry. Missing is reported only when PR and workflow-run inventories are complete and the current immutable PR head identity is unambiguous. Incomplete lookups remain deferred or unknown.",
    "",
    `API pages: ${String(report.scan.pullRequestPages)} PR, ${String(report.scan.workflowRunPages)} workflow runs; ${String(report.scan.apiRequests)} bounded requests. Errors: ${report.scan.errors.length === 0 ? "none" : report.scan.errors.join(", ")}.`,
    "",
    "| PR | Head repository | Head ref | Head SHA | CI classification | Evidence |",
    "| ---: | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "Categories: missing, startup failure, queued/pending/executing, approval required, completed outcomes, merge conflict, unknown, and deferred.",
    "",
  ].join("\n");
}

function escapeCell(value) {
  return String(value)
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ")
    .replaceAll("\r", " ");
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const report = await collectPrCiHealth({
      repository: process.env.CI_REPOSITORY,
      repositoryId: process.env.CI_REPOSITORY_ID,
      defaultBranch: process.env.CI_DEFAULT_BRANCH,
    });
    const paths = await writePrCiHealthReport(
      report,
      process.env.CI_PR_HEALTH_DIRECTORY ?? OUTPUT_DIRECTORY,
    );
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        renderMarkdownSummary(report),
        "utf8",
      );
    process.stdout.write(
      `Wrote ${report.pullRequests.length} recent PR CI records to ${paths.jsonPath}\n`,
    );
  } catch (cause) {
    process.stderr.write(
      `PR CI health telemetry failed: ${cause instanceof Error ? cause.message : "unknown_error"}\n`,
    );
    process.exitCode = 1;
  }
}
