import { err, ok, type Result } from "../result.js";
import type { TaskCheckOutcome } from "./appTaskChecks.js";
import type { ComputerAction } from "./computerActions.js";

/**
 * The witness of an exported task, in order: the seed must fail a check, the
 * edit pass every one, a near miss fail one again, and the seed that
 * `data/reset` restores must give each check its seed result.
 */
export const WITNESS_STAGES = [
  "seed",
  "after_edit",
  "near_miss",
  "after_reset",
] as const;
export type WitnessStage = (typeof WITNESS_STAGES)[number];

/** What a stage's checks must show for the witness to hold. */
export type WitnessExpectation = "some_fail" | "all_pass";

/**
 * What the witness reads of a computer's action log: how many actions it
 * logged, and the index of the last applied action of each kind, which hold
 * however many entries the log has dropped.
 */
export interface WitnessActionLog {
  readonly total: number;
  readonly lastApplied: Readonly<Partial<Record<ComputerAction, number>>>;
  /**
   * The index of the last reset whose reply was lost. It is not applied, and
   * it is not absent: a near miss cannot use the input before it.
   */
  readonly lastUnsettled?: Readonly<Partial<Record<ComputerAction, number>>>;
}

/** One stage's checks, with how many logged actions came before it. */
export type WitnessStageRecord = {
  readonly stage: WitnessStage;
  readonly actions_before: number;
  readonly checked_at: string;
  readonly expectation: WitnessExpectation;
  readonly held: boolean;
  /** Whether the app's files had held for the settle window when the stage was graded, rather than at its bound. */
  readonly settled: boolean;
  /** Whether a read still in flight at the settle bound was cut, so the stage graded the last completed read. */
  readonly read_cut: boolean;
  readonly results: TaskCheckOutcome[];
  /** Why a stage did not hold when its results alone do not say, and what to do. */
  readonly remediation?: string;
};

const EXPECTATIONS: Readonly<Record<WitnessStage, WitnessExpectation>> = {
  seed: "some_fail",
  after_edit: "all_pass",
  near_miss: "some_fail",
  after_reset: "some_fail",
};

/** Actions that change the app through its own interface; a reset restores the seed instead. */
const INPUT = [
  "click",
  "drag",
  "scroll",
  "type",
  "type_secret",
  "key",
] as const;

export const stageExpectation = (stage: WitnessStage): WitnessExpectation =>
  EXPECTATIONS[stage];

/** What a stage's results show of it: that it held, that it did not, or, when only undecided checks could tell, nothing. */
export type StageVerdict = "held" | "not_held" | "undecided";

type ComparedOutcome = Pick<TaskCheckOutcome, "id" | "passed" | "undecided">;

interface StageAssessment {
  readonly verdict: StageVerdict;
  readonly unrestored: readonly string[];
  readonly unreadSeed: readonly string[];
}

/** Grade the stage and keep the reset comparison facts used to explain its verdict. */
export const assessWitnessStage = (
  stage: WitnessStage,
  results: readonly ComparedOutcome[],
  stages: readonly WitnessStageRecord[] = [],
): StageAssessment => {
  const unrestored: string[] = [];
  const unreadSeed: string[] = [];
  if (stage === "after_reset") {
    const seed = new Map(
      stages
        .find((filed) => filed.stage === "seed")
        ?.results.map((result) => [result.id, result]),
    );
    let decidedMismatch = false;
    for (const result of results) {
      const filed = seed.get(result.id);
      const unread = result.undecided === true;
      if (filed !== undefined && (filed.undecided === true || unread))
        unreadSeed.push(result.id);
      if (
        filed === undefined ||
        (filed.undecided !== true && filed.passed !== result.passed)
      ) {
        unrestored.push(result.id);
        decidedMismatch ||= !unread;
      }
    }
    if (decidedMismatch) return { verdict: "not_held", unrestored, unreadSeed };
    if (unrestored.length > 0 || unreadSeed.length > 0)
      return { verdict: "undecided", unrestored, unreadSeed };
  }
  const failed = results.filter((result) => !result.passed);
  const shown = failed.some((result) => result.undecided !== true);
  let verdict: StageVerdict;
  if (EXPECTATIONS[stage] === "some_fail")
    verdict = shown ? "held" : failed.length > 0 ? "undecided" : "not_held";
  else if (shown || results.length === 0) verdict = "not_held";
  else verdict = failed.length > 0 ? "undecided" : "held";
  return { verdict, unrestored, unreadSeed };
};

/** Why an edit or a near miss is not one: no input since the stage before, or a reset after the last input. */
const notAnEdit = (
  stage: WitnessStage,
  since: string,
  latest: {
    readonly input: number;
    readonly reset: number;
    readonly unsettledReset: number;
    readonly from: number;
  },
): string | undefined => {
  if (latest.input < latest.from)
    return `Before checking ${stage}, act on the app with act_on_build_computer: no click, drag, scroll, type, type_secret or key was applied since ${since}, and a reset does not count.`;
  if (
    latest.unsettledReset > latest.reset &&
    latest.unsettledReset > latest.input
  )
    return `A reset since ${since} lost its reply, so whether it restored the seed is unknown. Reset again, or act after a reset whose reply you have, before checking ${stage}.`;
  if (latest.reset > latest.input)
    return `A reset since ${since} put the seed back; act on the app after it before checking ${stage}.`;
  return undefined;
};

/**
 * Whether `stage` may be checked now, given the stages already checked and
 * the action log; its value is where this stage's actions end. The edit and
 * the near miss each need an applied click, drag, scroll, type, typed secret
 * or key since the stage before, with no reset after the last of them; the
 * check after reset needs a reset since the stage before as the last change.
 */
export const admitWitnessStage = (
  stages: readonly WitnessStageRecord[],
  stage: WitnessStage,
  log: WitnessActionLog,
): Result<number, string> => {
  const expected = WITNESS_STAGES[stages.length];
  if (expected === undefined)
    return err(
      "This witness has ended; start a fresh computer from the bundle to witness again.",
    );
  if (stage !== expected)
    return err(
      `The witness checks ${WITNESS_STAGES.join(", ")} in that order; the next stage is ${expected}.`,
    );
  const latest = {
    from: stages.at(-1)?.actions_before ?? 0,
    input: Math.max(-1, ...INPUT.map((kind) => log.lastApplied[kind] ?? -1)),
    reset: log.lastApplied.reset ?? -1,
    unsettledReset: log.lastUnsettled?.reset ?? -1,
  };
  const edit =
    stage === "after_edit" || stage === "near_miss"
      ? notAnEdit(stage, stages.at(-1)?.stage ?? "the start", latest)
      : undefined;
  if (edit !== undefined) return err(edit);
  if (
    stage === "after_reset" &&
    latest.unsettledReset > latest.reset &&
    latest.unsettledReset >= latest.from
  )
    return err(
      "The last reset's reply was lost, so whether it restored the seed is unknown. Reset again, then check after_reset once that reset is applied.",
    );
  if (
    stage === "after_reset" &&
    (latest.reset < latest.from || latest.reset < latest.input)
  )
    return err(
      "Before checking after_reset, reset the app with act_on_build_computer action reset, and change nothing after it.",
    );
  return ok(log.total);
};
