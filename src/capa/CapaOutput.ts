import { z } from "zod";

import type {
  CapaAddress,
  CapaRuleMatch,
  CapaRun,
} from "../domain/capa/capaMatches.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";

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
    scopes: z.object({ static: optionalText, dynamic: optionalText }).nullish(),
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

const FILE_LIMITATION_NAMESPACE = "internal/limitation/";

export interface CapaFileLimitation {
  readonly rule: string;
  readonly reason: string | null;
}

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
