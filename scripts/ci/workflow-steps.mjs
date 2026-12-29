import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

export const CI_WORKFLOW = ".github/workflows/ci.yml";

const independentJobs = [
  "apple-artifacts",
  "docs",
  "package-e2e",
  "python",
  "reconstruction-readiness",
  "reverse-tools-quality",
  "static",
  "static-deep",
];

function workflowInputs(source, parseDocument, eligibleJobs) {
  if (!source || source.includes("\uFFFD")) return undefined;
  const document = parseDocument(source);
  if (document.errors.length || document.warnings.length) return undefined;
  const workflow = document.toJS();
  const jobs = { ...workflow.jobs };
  const steps = {};
  const ranges = [];
  for (const name of eligibleJobs) {
    if (!Object.hasOwn(jobs, name)) continue;
    const { steps: sequence, ...job } = jobs[name];
    if (!Array.isArray(sequence) || !sequence.length) return undefined;
    const [start, end] = document.getIn(["jobs", name, "steps"], true).range;
    ranges.push([start, end]);
    steps[name] = sequence;
    jobs[name] = job;
  }
  const outside = [];
  let offset = 0;
  for (const [start, end] of ranges.sort(([a], [b]) => a - b)) {
    outside.push(source.slice(offset, start));
    offset = end;
  }
  outside.push(source.slice(offset));
  return { shared: { outside, workflow: { ...workflow, jobs } }, steps };
}

export function verifiedWorkflowSteps(
  repository,
  request,
  { base, files, packageChecks },
) {
  try {
    const { base: target, head, workflowMerge: merge } = request;
    if (!isDeepStrictEqual(repository.changedFiles(target, merge), files))
      return false;
    const { parseDocument } = createRequire(import.meta.url)("yaml");
    const eligibleJobs = packageChecks
      ? [...independentJobs, "windows-native-build", "windows-curated"]
      : independentJobs;
    const inputs = new Map();
    const read = (revision) => {
      if (!inputs.has(revision))
        inputs.set(
          revision,
          workflowInputs(
            repository.readFiles(revision, [CI_WORKFLOW]).get(CI_WORKFLOW),
            parseDocument,
            eligibleJobs,
          ),
        );
      return inputs.get(revision);
    };
    return [
      [base, head],
      [target, merge],
    ].every(([before, after]) => {
      const left = read(before);
      const right = read(after);
      return (
        left &&
        right &&
        isDeepStrictEqual(left.shared, right.shared) &&
        !isDeepStrictEqual(left.steps, right.steps)
      );
    });
  } catch {
    return false;
  }
}
