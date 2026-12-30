import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const patch = fileURLToPath(
  new URL("../../patches/release-please+17.11.2.patch", import.meta.url),
);
const githubRequestResources = [
  [/^\/repos\/[^/]+\/[^/]+\/contents(?:\/|$)/u, "repository contents"],
  [/^\/repos\/[^/]+\/[^/]+\/git\/refs?(?:\/|$)/u, "Git ref"],
  [/^\/repos\/[^/]+\/[^/]+\/pulls(?:\/|$)/u, "pull request"],
  [/^\/graphql$/u, "GraphQL"],
];

export function describeReleaseProposalError(error) {
  if (!(error instanceof Error)) return String(error);
  const requestError =
    error.status === undefined && error.cause instanceof Error
      ? error.cause
      : error;
  const { status, request } = requestError;
  const description = /^\s*<(?:!doctype\s+html\b|html[\s>])/iu.test(
    error.message,
  )
    ? "GitHub returned an HTML error response"
    : error.message || error.name || "Unknown error";
  if (!Number.isInteger(status) || status < 400 || status > 599)
    return description;
  const method = request?.method;
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method))
    return `${description} (HTTP ${status})`;
  const url = typeof request?.url === "string" ? URL.parse(request.url) : null;
  // Render only fixed labels. The request URL may carry sensitive input.
  const resource =
    url?.origin === "https://api.github.com"
      ? githubRequestResources.find(([pattern]) =>
          pattern.test(url.pathname),
        )?.[1]
      : undefined;
  return `${description} (HTTP ${status}, ${method}${resource ? ` ${resource}` : ""})`;
}

export async function applyReleasePleasePatch(
  directory = dirname(require.resolve("release-please/package.json")),
) {
  const metadata = JSON.parse(
    await readFile(`${directory}/package.json`, "utf8"),
  );
  if (metadata.version !== "17.11.2") {
    throw new Error(
      "The release proposal patch requires release-please 17.11.2",
    );
  }
  const gitApply = (...args) =>
    execute("git", ["apply", ...args, patch], { cwd: directory });
  const check = async (reverse) => {
    try {
      await gitApply("--check", ...(reverse ? ["--reverse"] : []));
      return true;
    } catch (error) {
      if (error.code === 1) return false;
      throw error;
    }
  };
  if (await check(false)) {
    await gitApply();
  } else if (!(await check(true))) {
    throw new Error(
      "The release proposal dependency patch does not match the installed source",
    );
  }
}

export async function releaseProposalSearchDepth(run, sourceSha) {
  if (!/^[a-f0-9]{40}$/u.test(sourceSha ?? "")) {
    throw new Error("Expected an exact release proposal source SHA");
  }
  const { requireCompleteReleaseHistory } = await import("./release-notes.mjs");
  await requireCompleteReleaseHistory(run);
  const text = (await run("git", ["rev-list", "--count", sourceSha])).trim();
  const count = Number(text);
  if (!/^[1-9][0-9]*$/u.test(text) || !Number.isSafeInteger(count)) {
    throw new Error("Git returned an invalid release history size");
  }
  return count;
}

export async function createReleaseProposal(run, context, loadManifest) {
  if (context.eventName === "push" && context.targetBranch === "main") {
    const { readMergedReleasePullRequest } =
      await import("./release-pull-request.mjs");
    const release = await readMergedReleasePullRequest(run, {
      repository: context.repository,
      source: context.sourceSha,
      targetBranch: context.targetBranch,
    });
    if (release !== undefined)
      return { kind: "release-merge", pullRequest: release.number };
  }
  const depth = await releaseProposalSearchDepth(run, context.sourceSha);
  const manifest = await loadManifest(depth);
  return {
    kind: "proposal",
    pullRequests: (await manifest.createPullRequests()).filter(Boolean),
  };
}
