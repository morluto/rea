import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { digestSchema } from "../digests.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";

export const PYTHON_PYC_HEADER_BYTES = 16;
const PYTHON_PYC_HASH_BASED = 0x1;
const PYTHON_PYC_CHECK_SOURCE = 0x2;
export const PYTHON_PYC_SLICE_MAGIC = 3608;

export const interpretPythonPycHeaderFlags = (flags: number) => {
  const hashBased = (flags & PYTHON_PYC_HASH_BASED) !== 0;
  const checkSource = (flags & PYTHON_PYC_CHECK_SOURCE) !== 0;
  return {
    hashBased,
    checkSource,
    inactiveCheckSource: checkSource && !hashBased,
    hasUnknownFlags:
      (flags & ~(PYTHON_PYC_HASH_BASED | PYTHON_PYC_CHECK_SOURCE)) !== 0,
  };
};

const uint = z.number().int().min(0).max(0xffffffff);
const index = z.number().int().nonnegative();
const signedInt32 = z.number().int().min(-0x80000000).max(0x7fffffff);
const nonNegativeInt32 = z.number().int().min(0).max(0x7fffffff);

export const PYTHON_PYC_CODE_LAYOUTS = ["py37", "py38", "py311"] as const;
export type PythonPycCodeLayout = (typeof PYTHON_PYC_CODE_LAYOUTS)[number];

interface PythonPycMarshalProfile {
  readonly code_layout: PythonPycCodeLayout;
  readonly negative_code_fields: "accepted" | "revision-dependent" | "rejected";
}

const profiles = (
  values: readonly number[],
  code_layout: PythonPycCodeLayout,
  negative_code_fields: PythonPycMarshalProfile["negative_code_fields"] = "rejected",
): ReadonlyArray<readonly [number, PythonPycMarshalProfile]> =>
  values.map((magic) => [magic, { code_layout, negative_code_fields }]);

const consecutiveProfiles = (
  start: number,
  end: number,
  code_layout: PythonPycCodeLayout,
): ReadonlyArray<readonly [number, PythonPycMarshalProfile]> =>
  profiles(
    Array.from({ length: end - start + 1 }, (_, offset) => start + offset),
    code_layout,
  );

const PYTHON_PYC_MARSHAL_PROFILES: ReadonlyMap<
  number,
  PythonPycMarshalProfile
> = new Map([
  ...profiles([3390, 3391, 3392, 3393, 3394], "py37", "accepted"),
  ...profiles([3400, 3401], "py37", "accepted"),
  ...profiles([3410], "py38", "revision-dependent"),
  ...profiles([3411, 3412, 3413], "py38"),
  ...consecutiveProfiles(3420, 3425, "py38"),
  ...consecutiveProfiles(3430, 3439, "py38"),
  ...consecutiveProfiles(3494, 3495, "py311"),
  ...consecutiveProfiles(3500, 3531, "py311"),
  ...consecutiveProfiles(3550, 3571, "py311"),
  ...profiles([3627, 3666], "py311"),
]);

export const pythonPycMarshalProfile = (
  magic: number,
): PythonPycMarshalProfile | null =>
  PYTHON_PYC_MARSHAL_PROFILES.get(magic) ?? null;

export const PYTHON_PYC_READ_BUDGETS = {
  max_file_bytes: {
    minimum: 16,
    maximum: 64 * 1024 * 1024,
    default_value: 16 * 1024 * 1024,
  },
  max_objects: { minimum: 1, maximum: 65536, default_value: 16384 },
  max_depth: { minimum: 1, maximum: 256, default_value: 64 },
  max_string_bytes: {
    minimum: 1,
    maximum: 8 * 1024 * 1024,
    default_value: 1024 * 1024,
  },
} as const;
export type PythonPycReadBudget = keyof typeof PYTHON_PYC_READ_BUDGETS;

const pycBudget = (parameter: PythonPycReadBudget): ParameterBudget => ({
  ...PYTHON_PYC_READ_BUDGETS[parameter],
  unit:
    parameter === "max_objects" || parameter === "max_depth"
      ? "count"
      : "bytes",
});

export const pythonPycBudgetLimit = (
  parameter: PythonPycReadBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(parameter, pycBudget(parameter), effectiveValue);

const budget = (name: PythonPycReadBudget) =>
  parameterBudgetSchema(pycBudget(name));

export const pythonPycLimitsSchema = z.strictObject({
  max_file_bytes: budget("max_file_bytes").describe(
    "Maximum selected file size in bytes; exceeding the budget fails without partial success",
  ),
  max_objects: budget("max_objects").describe(
    "Maximum marshal objects to examine; exceeding the budget fails without partial success",
  ),
  max_depth: budget("max_depth").describe(
    "Maximum marshal nesting depth; exceeding the budget fails without partial success",
  ),
  max_string_bytes: budget("max_string_bytes").describe(
    "Maximum bytes retained for one marshal string or byte string; exceeding the budget fails without partial success",
  ),
});

export type PythonPycLimits = z.infer<typeof pythonPycLimitsSchema>;
export const inspectPythonPycInputSchema = pythonPycLimitsSchema.extend({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the selected CPython .pyc file",
  ),
});

export const PYTHON_PYC_CONST_PREVIEW_LIMIT = 80;
export const PYTHON_PYC_INT_PREVIEW_BITS = 256;

const pythonFloatSchema = z.union([
  z.number(),
  z.enum(["inf", "-inf", "nan", "-0.0"]),
]);

const pythonConstSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("bool"), value: z.boolean() }),
  z.strictObject({
    kind: z.literal("int"),
    bits: uint,
    value: z.string().min(1).max(PYTHON_PYC_CONST_PREVIEW_LIMIT).nullable(),
  }),
  z.strictObject({ kind: z.literal("float"), value: pythonFloatSchema }),
  z.strictObject({
    kind: z.literal("str"),
    bytes: uint,
    truncated: z.boolean(),
    value: z.string().max(PYTHON_PYC_CONST_PREVIEW_LIMIT),
  }),
  z.strictObject({
    kind: z.literal("bytes"),
    bytes: uint,
    sha256: digestSchema,
  }),
  z.strictObject({
    kind: z.literal("code"),
    name: z.string(),
    firstlineno: signedInt32,
  }),
  z.strictObject({ kind: z.literal("tuple"), length: uint }),
  z.strictObject({ kind: z.literal("list"), length: uint }),
  z.strictObject({ kind: z.literal("set"), length: uint }),
  z.strictObject({ kind: z.literal("frozenset"), length: uint }),
  z.strictObject({ kind: z.literal("dict"), length: uint }),
  z.strictObject({ kind: z.literal("ellipsis") }),
  z.strictObject({ kind: z.literal("slice") }),
  z.strictObject({
    kind: z.literal("complex"),
    real: pythonFloatSchema,
    imag: pythonFloatSchema,
  }),
  z.strictObject({ kind: z.literal("other"), type: z.string().min(1) }),
]);

const pythonCodeFields = {
  name: z.string(),
  qualname: z.string().nullable(),
  filename: z.string(),
  firstlineno: signedInt32,
  argcount: nonNegativeInt32,
  posonlyargcount: nonNegativeInt32.nullable(),
  kwonlyargcount: nonNegativeInt32,
  nlocals: nonNegativeInt32.nullable(),
  stacksize: signedInt32,
  flags: signedInt32,
  names: z.array(z.string()),
  varnames: z.array(z.string()).nullable(),
  freevars: z.array(z.string()).nullable(),
  cellvars: z.array(z.string()).nullable(),
  localsplusnames: z.array(z.string()).nullable(),
  localspluskinds_hex: z.string().nullable(),
  bytecode: z.strictObject({
    bytes: uint,
    sha256: digestSchema,
  }),
  consts: z.array(pythonConstSchema),
};

export type PythonPycConst = z.infer<typeof pythonConstSchema>;

const pythonCodeObjectSchema = z.strictObject({
  ...pythonCodeFields,
  nested_code: z.array(index),
});
export type PythonPycCodeObject = z.infer<typeof pythonCodeObjectSchema>;

export const pythonPycHeaderSchema = z
  .strictObject({
    magic: z.number().int().min(0).max(0xffff),
    python_version: z.string().min(1),
    code_layout: z.enum(PYTHON_PYC_CODE_LAYOUTS),
    flags: uint,
    hash_based: z.boolean(),
    check_source: z
      .boolean()
      .describe(
        "Stored PEP 552 check-source bit. It applies only when hash_based is true.",
      ),
    source_hash_hex: z
      .string()
      .regex(/^[0-9a-f]{16}$/u)
      .nullable(),
    source_mtime: uint.nullable(),
    source_size: uint.nullable(),
  })
  .superRefine((header, context) => {
    const { hashBased, checkSource } = interpretPythonPycHeaderFlags(
      header.flags,
    );
    for (const [field, value] of [
      ["hash_based", hashBased],
      ["check_source", checkSource],
    ] as const)
      if (header[field] !== value)
        context.addIssue({
          code: "custom",
          path: [field],
          message: `${field} disagrees with its recorded header flag.`,
        });
    if (hashBased === (header.source_hash_hex === null))
      context.addIssue({
        code: "custom",
        path: ["source_hash_hex"],
        message:
          "Hash-based pycs require an 8-byte source hash; others must omit it.",
      });
    if (hashBased === (header.source_mtime !== null))
      context.addIssue({
        code: "custom",
        path: ["source_mtime"],
        message: "Timestamp pycs require mtime; hash-based pycs must omit it.",
      });
    if (hashBased === (header.source_size !== null))
      context.addIssue({
        code: "custom",
        path: ["source_size"],
        message:
          "Timestamp pycs require source_size; hash-based pycs must omit it.",
      });
  });

export const pythonPycSchema = z
  .strictObject({
    artifact: z.strictObject({
      path: localPathStringSchema,
      sha256: digestSchema,
      bytes: index,
    }),
    header: pythonPycHeaderSchema,
    code_objects: z.array(pythonCodeObjectSchema).min(1),
    coverage: z.strictObject({
      status: knownCoverageStatusSchema,
      objects: uint,
      code_objects: uint,
      marshal_bytes: uint,
      trailing_bytes: uint.default(0),
      marshal_depth: uint,
    }),
    limitations: z.array(z.string().min(1)).min(1),
  })
  .superRefine((report, context) => {
    if (report.artifact.bytes < PYTHON_PYC_HEADER_BYTES) {
      context.addIssue({
        code: "custom",
        path: ["artifact", "bytes"],
        message: "A pyc header does not fit in the selected artifact.",
      });
    }
    const marshalBytes = report.artifact.bytes - PYTHON_PYC_HEADER_BYTES;
    if (report.coverage.marshal_bytes !== marshalBytes) {
      context.addIssue({
        code: "custom",
        path: ["coverage", "marshal_bytes"],
        message: "Marshal byte count disagrees with the header-stripped file.",
      });
    }
    const { trailing_bytes: trailing, status } = report.coverage;
    if ((status === "complete") !== (trailing === 0))
      context.addIssue({
        code: "custom",
        path: ["coverage", "trailing_bytes"],
        message: "Only a report without trailing bytes is complete.",
      });
    if (report.coverage.code_objects !== report.code_objects.length) {
      context.addIssue({
        code: "custom",
        path: ["coverage", "code_objects"],
        message: "Code-object coverage disagrees with the listed code objects.",
      });
    }
    if (
      report.coverage.objects < report.code_objects.length ||
      report.coverage.objects > marshalBytes - trailing
    )
      context.addIssue({
        code: "custom",
        path: ["coverage", "objects"],
        message:
          "Marshal objects must cover all listed code objects and cannot exceed the decoded marshal byte count.",
      });
    report.code_objects.forEach((code, owner) => {
      if (
        code.localspluskinds_hex !== null &&
        code.localspluskinds_hex.length !==
          (code.localsplusnames?.length ?? 0) * 2
      )
        context.addIssue({
          code: "custom",
          path: ["code_objects", owner, "localspluskinds_hex"],
          message:
            "co_localspluskinds length does not match co_localsplusnames.",
        });
      code.nested_code.forEach((nested, position) => {
        if (nested >= report.code_objects.length)
          context.addIssue({
            code: "custom",
            path: ["code_objects", owner, "nested_code", position],
            message: "Nested code index does not name a listed code object.",
          });
      });
    });
  });

export type PythonPyc = z.infer<typeof pythonPycSchema>;
export type InspectPythonPycInput = z.infer<typeof inspectPythonPycInputSchema>;
