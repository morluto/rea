import { z } from "zod";

import type {
  CapaAddress,
  CapaRuleMatch,
  CapaRun,
} from "../domain/capa/capaMatches.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";

/**
 * The parts of capa's JSON result document (`capa -j`, capa 7 and later)
 * this tool reports. Unknown fields are ignored so newer capa releases that
 * add fields keep parsing; a document without these fields is refused.
 */
const addressDocument = z.object({
  type: z.string().min(1),
  value: z.unknown().optional(),
});

const optionalText = z.string().nullish();

const attackDocument = z.object({
  id: z.string().min(1),
  tactic: optionalText,
  technique: optionalText,
  subtechnique: optionalText,
});

const mbcDocument = z.object({
  id: z.string().min(1),
  objective: optionalText,
  behavior: optionalText,
  method: optionalText,
});

const ruleDocument = z.object({
  meta: z.object({
    name: z.string().min(1),
    namespace: optionalText,
    /** capa 7 names a static and a dynamic scope. */
    scopes: z.object({ static: optionalText, dynamic: optionalText }).nullish(),
    /** capa 6 and earlier name one scope. */
    scope: optionalText,
    attack: z.array(attackDocument).nullish(),
    mbc: z.array(mbcDocument).nullish(),
    description: optionalText,
    lib: z.boolean().nullish(),
    is_subscope_rule: z.boolean().nullish(),
  }),
  matches: z.array(z.tuple([addressDocument, z.unknown()])),
});

const resultDocument = z.object({
  meta: z.object({
    version: z.string().min(1),
    flavor: optionalText,
    analysis: z
      .object({
        format: optionalText,
        arch: optionalText,
        os: optionalText,
        base_address: addressDocument.nullish(),
      })
      .nullish(),
  }),
  rules: z.record(z.string(), ruleDocument),
});

/**
 * capa's file-limitation rules (`internal/limitation/static` and
 * `internal/limitation/dynamic` in capa-rules) match packed, installer,
 * AutoIt and similar files whose code capa cannot see statically. Without
 * `-j`, capa exits 14 on one; with `-j` it reports the match in the result
 * document and exits 0.
 */
const FILE_LIMITATION_NAMESPACE = "internal/limitation/";

/** One capa file-limitation rule that matched the analyzed file. */
export interface CapaFileLimitation {
  readonly rule: string;
  /** The first line of the rule's description, such as "This sample appears to be packed." */
  readonly reason: string | null;
}

/** What one capa result document reports, with addresses bounded per rule. */
export interface CapaParsedResult {
  readonly run: CapaRun;
  readonly rules: readonly CapaRuleMatch[];
  readonly fileLimitations: readonly CapaFileLimitation[];
  readonly libraryRules: number;
  readonly matchAddresses: number;
  readonly listedMatchAddresses: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** An address value REA can carry exactly; any other shape becomes null. */
const address = (document: z.infer<typeof addressDocument>): CapaAddress => {
  const { value } = document;
  if (isCount(value)) return { type: document.type, value };
  if (Array.isArray(value) && value.every(isCount))
    return { type: document.type, value: [...value] };
  return { type: document.type, value: null };
};

const text = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value === "" ? null : value;

const firstLine = (value: string | null | undefined): string | null =>
  text(
    value
      ?.split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0),
  );

/**
 * Parse capa's JSON result document. Library and subscope rules, which capa
 * hides from its own reports, are counted and not listed. File-limitation
 * rules are returned separately, not as capabilities. Each rule lists at most
 * `maxMatchesPerRule` addresses and counts the rest.
 */
export const parseCapaResult = (
  stdout: string,
  maxMatchesPerRule: number,
): Result<CapaParsedResult, string> => {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch (cause) {
    return err(`capa stdout is not a JSON document (${errorMessage(cause)})`);
  }
  const parsed = resultDocument.safeParse(json);
  if (!parsed.success)
    return err(
      `capa stdout is not a capa result document: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  const { meta, rules } = parsed.data;
  const analysis = meta.analysis ?? undefined;
  const listed: CapaRuleMatch[] = [];
  const fileLimitations: CapaFileLimitation[] = [];
  let libraryRules = 0;
  let matchAddresses = 0;
  let listedMatchAddresses = 0;
  for (const rule of Object.values(rules)) {
    if (rule.meta.lib === true || rule.meta.is_subscope_rule === true) {
      libraryRules += 1;
      continue;
    }
    if (rule.meta.namespace?.startsWith(FILE_LIMITATION_NAMESPACE) === true) {
      fileLimitations.push({
        rule: rule.meta.name,
        reason: firstLine(rule.meta.description),
      });
      continue;
    }
    const addresses = rule.matches
      .slice(0, maxMatchesPerRule)
      .map(([at]) => address(at));
    matchAddresses += rule.matches.length;
    listedMatchAddresses += addresses.length;
    listed.push({
      name: rule.meta.name,
      namespace: text(rule.meta.namespace),
      scopes: {
        static: text(rule.meta.scopes?.static ?? rule.meta.scope),
        dynamic: text(rule.meta.scopes?.dynamic),
      },
      attack: (rule.meta.attack ?? []).map((entry) => ({
        id: entry.id,
        tactic: text(entry.tactic),
        technique: text(entry.technique),
        subtechnique: text(entry.subtechnique),
      })),
      mbc: (rule.meta.mbc ?? []).map((entry) => ({
        id: entry.id,
        objective: text(entry.objective),
        behavior: text(entry.behavior),
        method: text(entry.method),
      })),
      match_count: rule.matches.length,
      match_addresses: addresses,
    });
  }
  return ok({
    run: {
      version: meta.version,
      flavor: text(meta.flavor),
      format: text(analysis?.format),
      arch: text(analysis?.arch),
      os: text(analysis?.os),
      base_address:
        analysis?.base_address === undefined || analysis.base_address === null
          ? null
          : address(analysis.base_address),
    },
    rules: listed,
    fileLimitations,
    libraryRules,
    matchAddresses,
    listedMatchAddresses,
  });
};
