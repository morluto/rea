import { processIdentityHasExited } from "./ProcessLifecycle.js";
import type {
  ProcessIdentityObservation,
  ProcessNativeRelationObservation,
  ProcessOwnershipFact,
  ProcessRunTokenObservation,
  ProcessTableEntry,
} from "./ProcessOwnership.js";

export interface RetainedProcessOwnershipCandidate {
  readonly pid: number;
  readonly identity: string | undefined;
  readonly process: ProcessTableEntry;
  readonly applicability:
    | "token-verified"
    | "related-ownership-unresolved"
    | "identity-unresolved";
  readonly scopeEvidence:
    | "run-token"
    | "current-token-owned-parent"
    | "capture-leader-pid"
    | "captured-process-group-id"
    | "native-identity-unresolved"
    | "unverified-table-relation"
    | "previously-related-generation";
  readonly token: ProcessRunTokenObservation;
  readonly relation:
    | Extract<ProcessNativeRelationObservation, { readonly state: "observed" }>
    | undefined;
  readonly diagnostic?: string;
}

export interface ProcessOwnershipEvidenceCoverage {
  readonly snapshotCount: number;
  readonly listedRows: number;
  readonly examinedPids: number;
  readonly retainedOnlyPids: number;
  readonly retainedOwned: number;
  readonly retainedUnresolved: number;
  readonly uncertainPids: readonly number[];
  readonly processTableCoverage: "unreported-by-host";
}

const projectObservedRelation = (
  relation: ProcessNativeRelationObservation | undefined,
): RetainedProcessOwnershipCandidate["relation"] =>
  relation?.state === "observed"
    ? {
        state: "observed",
        parentPid: relation.parentPid,
        processGroupId: relation.processGroupId,
      }
    : undefined;

export class ProcessOwnershipEvidenceOwner {
  readonly #candidates = new Map<number, RetainedProcessOwnershipCandidate>();
  #snapshotCount = 0;
  #coverage: ProcessOwnershipEvidenceCoverage = {
    snapshotCount: 0,
    listedRows: 0,
    examinedPids: 0,
    retainedOnlyPids: 0,
    retainedOwned: 0,
    retainedUnresolved: 0,
    uncertainPids: [],
    processTableCoverage: "unreported-by-host",
  };

  get candidates(): readonly RetainedProcessOwnershipCandidate[] {
    return [...this.#candidates.values()];
  }

  get coverage(): ProcessOwnershipEvidenceCoverage {
    return this.#coverage;
  }

  reconcile(
    facts: readonly ProcessOwnershipFact[],
    options: {
      readonly runId: string;
      readonly listedRows: number;
      readonly listedPids: ReadonlySet<number>;
      readonly leaderPid: number;
      readonly processGroupIds: ReadonlySet<number>;
      readonly scopeFacts?: readonly ProcessOwnershipFact[];
      readonly nativeExitedPids?: ReadonlySet<number>;
      readonly allowCapturedScope?: boolean;
      readonly unverifiedLineageRelations?: ReadonlyMap<
        number,
        Pick<ProcessTableEntry, "parentPid" | "processGroupId">
      >;
    },
  ): readonly RetainedProcessOwnershipCandidate[] {
    this.#snapshotCount += 1;
    const factsByPid = new Map(facts.map((fact) => [fact.process.pid, fact]));
    const sameGeneration = new Map<
      number,
      Extract<
        ProcessOwnershipFact["identityAfter"],
        { readonly state: "readable" }
      >
    >();
    const sameGenerationBefore = new Map<
      number,
      Extract<ProcessIdentityObservation, { readonly state: "readable" }>
    >();
    const tokenMatchedPids = new Set<number>();
    const uncertainPids = new Set<number>();
    const retiredPids = new Set<number>();

    for (const fact of facts) {
      if (fact.state !== "same-generation") continue;
      if (fact.identityAfter.state !== "readable") continue;
      sameGeneration.set(fact.process.pid, fact.identityAfter);
      if (
        fact.identityBefore.state === "readable" &&
        fact.identityBefore.identity === fact.identityAfter.identity
      )
        sameGenerationBefore.set(fact.process.pid, fact.identityBefore);
      if (fact.token.state === "readable" && fact.token.runId === options.runId)
        tokenMatchedPids.add(fact.process.pid);
    }

    const findScopeEvidence = (
      pid: number,
      generations: ReadonlyMap<
        number,
        Extract<ProcessIdentityObservation, { readonly state: "readable" }>
      >,
      tokenOwners: ReadonlySet<number>,
    ):
      | Exclude<
          RetainedProcessOwnershipCandidate["scopeEvidence"],
          "run-token" | "previously-related-generation"
        >
      | undefined => {
      let unverifiedRelation = false;
      const relationFor = (candidatePid: number) => {
        const identity = generations.get(candidatePid);
        if (identity?.relation?.state === "observed") return identity.relation;
        const fallback = options.unverifiedLineageRelations?.get(candidatePid);
        if (fallback === undefined) return undefined;
        const current = sameGeneration.get(candidatePid);
        // Only a same-generation native relation can disprove the earlier
        // scope. A replacement or unproven generation must not sever the
        // retained ancestry of a surviving descendant.
        if (current?.relation?.state === "observed") {
          if (identity === undefined) unverifiedRelation = true;
          return current.relation;
        }
        unverifiedRelation = true;
        return fallback;
      };
      const scoped = (
        evidence:
          | "captured-process-group-id"
          | "capture-leader-pid"
          | "current-token-owned-parent",
      ) =>
        unverifiedRelation ? ("unverified-table-relation" as const) : evidence;
      const relation = relationFor(pid);
      if (relation === undefined) return undefined;
      if (
        options.allowCapturedScope !== false &&
        options.processGroupIds.has(relation.processGroupId)
      )
        return scoped("captured-process-group-id");
      const visited = new Set<number>([pid]);
      let parentPid = relation.parentPid;
      while (!visited.has(parentPid)) {
        const parent = generations.get(parentPid);
        const previousParent = this.#candidates.get(parentPid);
        if (
          parent !== undefined &&
          (tokenOwners.has(parentPid) ||
            (previousParent?.applicability === "token-verified" &&
              parent.identity === previousParent.identity))
        )
          return scoped("current-token-owned-parent");
        if (
          options.allowCapturedScope !== false &&
          parentPid === options.leaderPid
        )
          return scoped("capture-leader-pid");
        visited.add(parentPid);
        const parentRelation = relationFor(parentPid);
        if (parentRelation === undefined) return undefined;
        parentPid = parentRelation.parentPid;
      }
      return undefined;
    };

    const scopeGenerations = new Map<
      number,
      Extract<ProcessIdentityObservation, { readonly state: "readable" }>
    >();
    const scopeBeforeGenerations = new Map<
      number,
      Extract<ProcessIdentityObservation, { readonly state: "readable" }>
    >();
    const scopeOwnedPids = new Set<number>();
    for (const observed of options.scopeFacts ?? facts) {
      const fact = observed.beforeExitSettlement ?? observed;
      if (
        fact.state !== "same-generation" ||
        fact.identityAfter.state !== "readable"
      )
        continue;
      scopeGenerations.set(fact.process.pid, fact.identityAfter);
      if (
        fact.identityBefore.state === "readable" &&
        fact.identityAfter.identity === fact.identityBefore.identity
      )
        scopeBeforeGenerations.set(fact.process.pid, fact.identityBefore);
      const previous = this.#candidates.get(fact.process.pid);
      if (
        (fact.token.state === "readable" &&
          fact.token.runId === options.runId) ||
        (previous?.applicability === "token-verified" &&
          previous.identity === fact.identityAfter.identity)
      )
        scopeOwnedPids.add(fact.process.pid);
    }
    const related = (pid: number) => {
      const current =
        findScopeEvidence(pid, sameGeneration, tokenMatchedPids) ??
        findScopeEvidence(pid, sameGenerationBefore, tokenMatchedPids);
      if (current !== undefined) return current;
      const original = scopeGenerations.get(pid);
      if (
        original === undefined ||
        sameGeneration.get(pid)?.identity !== original.identity
      )
        return undefined;
      const initial =
        findScopeEvidence(pid, scopeGenerations, scopeOwnedPids) ??
        findScopeEvidence(pid, scopeBeforeGenerations, scopeOwnedPids);
      return initial === undefined
        ? undefined
        : "previously-related-generation";
    };

    for (const [pid, previous] of this.#candidates) {
      if (options.nativeExitedPids?.has(pid)) {
        this.#candidates.delete(pid);
        retiredPids.add(pid);
        continue;
      }
      const fact = factsByPid.get(pid);
      if (fact === undefined) continue;
      if (
        fact.state === "absent" ||
        fact.state === "replaced" ||
        (previous.identity !== undefined &&
          fact.identityAfter.state === "readable" &&
          fact.identityAfter.identity !== previous.identity) ||
        processIdentityHasExited(fact.identityAfter)
      ) {
        this.#candidates.delete(pid);
        retiredPids.add(pid);
        continue;
      }
      if (fact.state !== "same-generation") {
        uncertainPids.add(pid);
        continue;
      }
      const identity = fact.identityAfter;
      if (identity.state !== "readable") {
        uncertainPids.add(pid);
        continue;
      }
      const matched =
        fact.token.state === "readable" && fact.token.runId === options.runId;
      if (previous.identity === undefined && !matched) {
        uncertainPids.add(pid);
        this.#candidates.set(pid, {
          ...previous,
          process: fact.process,
          token: fact.token,
          ...(fact.token.state === "unavailable"
            ? { diagnostic: fact.token.reason }
            : {}),
        });
        continue;
      }
      this.#candidates.set(pid, {
        pid,
        identity: identity.identity,
        process: fact.process,
        applicability:
          matched || previous.applicability === "token-verified"
            ? "token-verified"
            : "related-ownership-unresolved",
        scopeEvidence:
          matched || previous.applicability === "token-verified"
            ? "run-token"
            : (related(pid) ?? "previously-related-generation"),
        token: fact.token,
        relation: projectObservedRelation(identity.relation),
        ...(fact.token.state === "unavailable"
          ? { diagnostic: fact.token.reason }
          : {}),
      });
    }

    for (const fact of facts) {
      const pid = fact.process.pid;
      const matched =
        fact.token.state === "readable" && fact.token.runId === options.runId;
      const unresolvedReplacement = fact.state === "replaced" && matched;
      if (
        this.#candidates.has(pid) ||
        (retiredPids.has(pid) &&
          fact.state !== "same-generation" &&
          !unresolvedReplacement) ||
        fact.state === "absent" ||
        (fact.state === "replaced" && !matched) ||
        processIdentityHasExited(fact.identityAfter)
      )
        continue;
      const identity = fact.identityAfter;
      if (fact.state !== "same-generation" || identity.state !== "readable") {
        if (
          options.allowCapturedScope === false &&
          !matched &&
          related(pid) === undefined
        )
          continue;
        this.#candidates.set(pid, {
          pid,
          identity: undefined,
          process: fact.process,
          applicability: "identity-unresolved",
          scopeEvidence: "native-identity-unresolved",
          token: fact.token,
          relation: undefined,
          ...(fact.token.state === "unavailable"
            ? { diagnostic: fact.token.reason }
            : {}),
        });
        uncertainPids.add(pid);
        continue;
      }
      const unresolvedScope = matched ? undefined : related(pid);
      if (!matched && unresolvedScope === undefined) continue;
      this.#candidates.set(pid, {
        pid,
        identity: identity.identity,
        process: fact.process,
        applicability: matched
          ? "token-verified"
          : "related-ownership-unresolved",
        scopeEvidence: matched
          ? "run-token"
          : (unresolvedScope ?? "previously-related-generation"),
        token: fact.token,
        relation: projectObservedRelation(identity.relation),
        ...(fact.token.state === "unavailable"
          ? { diagnostic: fact.token.reason }
          : {}),
      });
    }

    const retainedOnlyPids = [...this.#candidates.keys()].filter(
      (pid) => !options.listedPids.has(pid),
    );
    this.#coverage = {
      snapshotCount: this.#snapshotCount,
      listedRows: options.listedRows,
      examinedPids: facts.length,
      retainedOnlyPids: retainedOnlyPids.length,
      retainedOwned: [...this.#candidates.values()].filter(
        ({ applicability }) => applicability === "token-verified",
      ).length,
      retainedUnresolved: [...this.#candidates.values()].filter(
        ({ applicability }) => applicability !== "token-verified",
      ).length,
      uncertainPids: [...uncertainPids].sort((left, right) => left - right),
      processTableCoverage: "unreported-by-host",
    };
    return this.candidates;
  }

  rowsForObservation(
    processes: readonly ProcessTableEntry[],
  ): readonly ProcessTableEntry[] {
    const byPid = new Map(processes.map((process) => [process.pid, process]));
    for (const candidate of this.#candidates.values())
      if (!byPid.has(candidate.pid))
        byPid.set(candidate.pid, candidate.process);
    return [...byPid.values()];
  }
}
