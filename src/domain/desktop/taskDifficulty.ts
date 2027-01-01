export type SolveOutcome =
  | "passed"
  | "scored below 1"
  | "unscored"
  | "failed"
  | "cancelled";

export type SolveRecord = {
  readonly outcome: SolveOutcome;
  readonly turns: number | null;
  readonly usd: number | null;
  readonly seconds: number;
  readonly failed_checks: string[];
  readonly instance_id: string | null;
  readonly error: string | null;
};

export interface PartialTaskMeasurement {
  readonly kind: "partial-task-measurement";
  readonly bundle: string;
  readonly task: string;
  readonly solves: readonly SolveRecord[];
}

export type Band = "in_band" | "too_easy" | "too_hard" | "undecided";

export type StopReason = "decided" | "budget" | "unfinished" | "cost_unknown";

const FIRST_SOLVES = 3;
const ALL_SOLVES = 5;
const MOST_BAND_PASSES = 3;
const MAX_UNFINISHED = 2;

const finished = (solve: SolveRecord): boolean =>
  solve.outcome === "passed" || solve.outcome === "scored below 1";

const passCount = (done: readonly SolveRecord[]): number =>
  done.filter((solve) => solve.outcome === "passed").length;

const bandOf = (done: number, passes: number): Band => {
  if (done >= ALL_SOLVES)
    return passes === 0
      ? "too_hard"
      : passes <= MOST_BAND_PASSES
        ? "in_band"
        : "too_easy";
  if (done >= FIRST_SOLVES && passes === 0) return "too_hard";
  if (done >= FIRST_SOLVES && passes === done) return "too_easy";
  return "undecided";
};

const costs = (solves: readonly SolveRecord[]): number[] | null => {
  const known: number[] = [];
  for (const { usd } of solves) {
    if (usd === null) return null;
    known.push(usd);
  }
  return known;
};

const spent = (solves: readonly SolveRecord[]): number | null =>
  costs(solves)?.reduce((total, usd) => total + usd, 0) ?? null;

export const nextSolve = (
  solves: readonly SolveRecord[],
  budgetUsd: number,
):
  | { readonly next: true }
  | { readonly next: false; readonly stopped: StopReason } => {
  const done = solves.filter(finished);
  if (bandOf(done.length, passCount(done)) !== "undecided")
    return { next: false, stopped: "decided" };
  if (solves.filter((solve) => !finished(solve)).length > MAX_UNFINISHED)
    return { next: false, stopped: "unfinished" };
  const known = costs(solves);
  if (known === null) return { next: false, stopped: "cost_unknown" };
  const projected =
    known.reduce((total, usd) => total + usd, 0) + Math.max(0, ...known);
  const rounding =
    Number.EPSILON * Math.max(projected, budgetUsd) * (solves.length + 2);
  return projected - budgetUsd > rounding
    ? { next: false, stopped: "budget" }
    : { next: true };
};

export type DifficultyRecord = {
  readonly model: string;
  readonly agent: string;
  readonly measured_at: string;
  readonly band: Band;
  readonly stopped: StopReason;
  readonly k: number;
  readonly passes: number;
  readonly unfinished: number;
  readonly usd: number | null;
  readonly budget_usd: number;
  readonly turns: (number | null)[];
  readonly failures_per_check: Record<string, number>;
  readonly solves: SolveRecord[];
  readonly task_sha256: string;
  readonly versions: { readonly rea: string; readonly agentenv: string | null };
};

const cents = (usd: number): number => Math.round(usd * 1e6) / 1e6;

export const difficultyRecord = (input: {
  readonly model: string;
  readonly agent: string;
  readonly solves: readonly SolveRecord[];
  readonly budgetUsd: number;
  readonly stopped: StopReason;
  readonly taskSha256: string;
  readonly versions: DifficultyRecord["versions"];
  readonly measuredAt: string;
}): DifficultyRecord => {
  const done = input.solves.filter(finished);
  const total = spent(input.solves);
  const failures = new Map<string, number>();
  for (const solve of done)
    for (const check of solve.failed_checks)
      failures.set(check, (failures.get(check) ?? 0) + 1);
  const passes = passCount(done);
  return {
    model: input.model,
    agent: input.agent,
    measured_at: input.measuredAt,
    band: bandOf(done.length, passes),
    stopped: input.stopped,
    k: done.length,
    passes,
    unfinished: input.solves.length - done.length,
    usd: total === null ? null : cents(total),
    budget_usd: input.budgetUsd,
    turns: done.map((solve) => solve.turns),
    failures_per_check: Object.fromEntries(failures),
    solves: [...input.solves],
    task_sha256: input.taskSha256,
    versions: input.versions,
  };
};

const BAND_WORDS: Readonly<Record<Band, string>> = {
  in_band: "in the band",
  too_easy: "too easy",
  too_hard: "too hard",
  undecided: "undecided",
};

const DIFFICULTY_HEADING = "## Measured difficulty";

export type DifficultySummary = Pick<
  DifficultyRecord,
  "model" | "passes" | "k" | "band" | "usd"
>;

export const difficultySection = (
  records: Readonly<Record<string, DifficultySummary>>,
): string =>
  `${DIFFICULTY_HEADING}

\`difficulty.json\` records each task's solves in fresh computers, by REA's \`measure_build_task\`: 3 solves, 2 more
unless they pass none or all, and a task is in the band when it passes 1 to 3 of 5.

${Object.entries(records)
  .map(
    ([name, record]) =>
      `- \`${name}\`: ${record.model} passed ${String(record.passes)} of ${String(record.k)}, ${BAND_WORDS[record.band]}, ${record.usd === null ? "cost unknown" : `$${record.usd.toFixed(2)} in all`}.`,
  )
  .join("\n")}
`;

const DIFFICULTY_HEADING_LINE = new RegExp(
  `(?:^|\\n)${DIFFICULTY_HEADING}(?=\\r?\\n|$)`,
  "u",
);

export const withDifficultySection = (
  readme: string,
  section: string,
): string => {
  const heading = DIFFICULTY_HEADING_LINE.exec(readme);
  if (heading === null) return `${readme.replace(/\n*$/u, "\n")}\n${section}`;
  const start = heading.index + heading[0].length - DIFFICULTY_HEADING.length;
  const afterHeading = start + DIFFICULTY_HEADING.length;
  const next = /\r?\n## /u.exec(readme.slice(afterHeading));
  const end = next === null ? readme.length : afterHeading + next.index;
  return `${readme.slice(0, start)}${section}${readme.slice(end)}`;
};
