import { posix } from "node:path";
import { z } from "zod";

import { digestSchema } from "../digests.js";
import { parentPath } from "../inventoryParentPath.js";
import {
  equalJsonValues,
  jsonValueSchema,
  type JsonValue,
} from "../jsonValue.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { isPlistDictionary } from "./plistUid.js";
import {
  anatomyTailMatches,
  findWithinRoot,
  isPrivilegedHelperPath,
  type appleBundleSchema,
} from "./appleBundleAnatomy.js";
import {
  APPLE_HELPER_SECTIONS,
  type AppleDeclarationRequest,
  type AppleDeclarationRequests,
  type AppleDeclarations,
  type AppleGraph,
  type AppleHelperPlist,
  type AppleHelperSlice,
  type ApplePropertyListRead,
} from "./appleDeclarations.js";

const pathSchema = z.string().min(1);
const text = z.string().nullable();
const texts = z.array(z.string()).nullable();
const keyPathSchema = z.array(z.string()).min(1);

const sourceSchema = z.strictObject({
  path: pathSchema,
  sha256: digestSchema,
  section: z
    .strictObject({
      name: z.enum([APPLE_HELPER_SECTIONS.info, APPLE_HELPER_SECTIONS.launchd]),
      basis: z.literal("toolchain-convention"),
      architectures: z.array(z.string()).min(1),
    })
    .nullable(),
  fields: z.record(z.string(), keyPathSchema),
});

const edgeFacts = {
  status: z.enum(["declared", "malformed", "unknown"]),
  problems: z.array(z.string()),
  malformed_values: z.array(
    z.strictObject({
      path: pathSchema,
      key_path: keyPathSchema,
      value: jsonValueSchema,
    }),
  ),
  sources: z.array(sourceSchema),
};

const launchdJobSchema = z.strictObject({
  kind: z.literal("launchd-job"),
  from_path: pathSchema,
  to_path: pathSchema,
  domain: z.enum(["agent", "daemon"]),
  label: text,
  bundle_program: text,
  program: text,
  program_arguments: texts,
  associated_bundle_identifiers: texts,
  program_target: z
    .strictObject({
      key: z.enum(["BundleProgram", "Program", "ProgramArguments"]),
      resolution: z.enum([
        "inventoried",
        "symlink",
        "missing",
        "outside-inventory",
        "unknown",
      ]),
      path: pathSchema,
    })
    .nullable(),
  ...edgeFacts,
});

const machServiceSchema = z.strictObject({
  kind: z.literal("mach-service"),
  from_path: pathSchema,
  to_path: z.null(),
  service_name: z.string(),
  ...edgeFacts,
});

const xpcServiceSchema = z.strictObject({
  kind: z.literal("xpc-service"),
  from_path: pathSchema.nullable(),
  to_path: pathSchema,
  service_name: text,
  service_type: text,
  service_type_documented: z.boolean().nullable(),
  run_loop_type: text,
  join_existing_session: z.boolean().nullable(),
  environment_variable_names: texts,
  ...edgeFacts,
});

const presence = z.enum(["present", "missing", "unknown"]);
const check = z.enum(["matched", "mismatched", "unknown"]);

const privilegedHelperSchema = z.strictObject({
  kind: z.literal("privileged-helper"),
  from_path: pathSchema.nullable(),
  to_path: pathSchema.nullable(),
  helper_name: z.string(),
  helper_file: presence,
  application_entry: presence,
  helper_requirement: text,
  client_requirements: texts,
  label: text,
  label_check: check,
  slices: z
    .array(
      z.strictObject({
        architecture: z.string(),
        label: text,
        client_requirements: texts,
        mach_services: texts,
      }),
    )
    .nullable(),
  ...edgeFacts,
});

const loginItemSchema = z.strictObject({
  kind: z.literal("login-item"),
  from_path: pathSchema.nullable(),
  to_path: pathSchema,
  bundle_identifier: text,
  ...edgeFacts,
});

const systemExtensionSchema = z.strictObject({
  kind: z.literal("system-extension"),
  from_path: pathSchema.nullable(),
  to_path: pathSchema,
  bundle_identifier: text,
  file_name_check: check,
  ...edgeFacts,
});

export const appleRelationshipSchema = z.discriminatedUnion("kind", [
  launchdJobSchema,
  machServiceSchema,
  xpcServiceSchema,
  privilegedHelperSchema,
  loginItemSchema,
  systemExtensionSchema,
]);
export type AppleRelationship = z.infer<typeof appleRelationshipSchema>;

type Bundle = z.infer<typeof appleBundleSchema>;
type Source = z.infer<typeof sourceSchema>;
type EdgeFacts = Pick<
  AppleRelationship,
  "status" | "problems" | "malformed_values" | "sources"
>;

const DOCUMENTED_SERVICE_TYPE = "Application";
const APPLICATION_ROLES: ReadonlySet<Bundle["role"]> = new Set([
  "application",
  "login-item",
  "helper-application",
  "nested-application",
]);

const isText = (value: JsonValue): value is string => typeof value === "string";
const isFlag = (value: JsonValue): value is boolean =>
  typeof value === "boolean";
const isTextList = (value: JsonValue): value is string[] =>
  Array.isArray(value) && value.every(isText);
const isDictionary = (value: JsonValue): value is Record<string, JsonValue> =>
  isPlistDictionary(value);

class EdgeReader {
  readonly #sources: Source[] = [];
  readonly #malformed: EdgeFacts["malformed_values"] = [];
  readonly #problems: string[] = [];
  #unknown = false;
  #malformedFile = false;

  source(
    request: Pick<Source, "path" | "sha256">,
    read: ApplePropertyListRead | undefined,
    section: Source["section"] = null,
  ): PropertyListFields | undefined {
    const origin =
      section === null ? request.path : `${request.path} (${section.name})`;
    if (read === undefined) return this.unknown(`${origin} was not read.`);
    const source: Source = { ...request, section, fields: {} };
    this.#sources.push(source);
    if (read.kind === "read")
      return new PropertyListFields(read.values, source, this.#malformed);
    this.#problems.push(`${origin}: ${read.reason}`);
    if (read.kind === "malformed") this.#malformedFile = true;
    else this.#unknown = true;
    return undefined;
  }

  note(problem: string): undefined {
    this.#problems.push(problem);
    return undefined;
  }

  unknown(problem: string): undefined {
    this.note(problem);
    this.#unknown = true;
    return undefined;
  }

  facts(): EdgeFacts {
    return {
      status:
        this.#malformedFile || this.#malformed.length > 0
          ? "malformed"
          : this.#unknown
            ? "unknown"
            : "declared",
      problems: [
        ...this.#problems,
        ...this.#malformed.map(
          ({ path, key_path: keyPath }) =>
            `${path}: ${keyPath.join(" > ")} has the wrong type.`,
        ),
      ],
      malformed_values: this.#malformed,
      sources: this.#sources,
    };
  }
}

class PropertyListFields {
  constructor(
    private readonly values: Readonly<Record<string, JsonValue>>,
    private readonly origin: Source,
    private readonly malformed: EdgeFacts["malformed_values"],
    private readonly prefix: readonly string[] = [],
  ) {}

  get<T extends JsonValue>(
    field: string,
    key: string,
    accepts: (value: JsonValue) => value is T,
  ): T | null {
    const value = Object.hasOwn(this.values, key)
      ? this.values[key]
      : undefined;
    if (value === undefined) return null;
    const keyPath = [...this.prefix, key];
    if (!accepts(value)) {
      this.malformed.push({ path: this.origin.path, key_path: keyPath, value });
      return null;
    }
    this.origin.fields[field] = keyPath;
    return value;
  }

  textOrList(field: string, key: string): string[] | null {
    const value = this.get(
      field,
      key,
      (candidate): candidate is string | string[] =>
        isText(candidate) || isTextList(candidate),
    );
    return typeof value === "string" ? [value] : value;
  }

  names(field: string, key: string): string[] | null {
    const value = this.get(field, key, isDictionary);
    return value === null ? null : Object.keys(value).sort();
  }

  nested(field: string, key: string): PropertyListFields | null {
    const value = this.get(field, key, isDictionary);
    if (value === null) return null;
    delete this.origin.fields[field];
    return new PropertyListFields(value, this.origin, this.malformed, [
      ...this.prefix,
      key,
    ]);
  }
}

const infoPlistRequests = (graph: AppleGraph) =>
  new Map(
    graph.components.bundle_metadata.map(({ path, sha256 }) => [
      path,
      { path, sha256 },
    ]),
  );

const isSystemExtension = ({ path, role }: Bundle): boolean =>
  (role === "system-extension" || role === "driver-extension") &&
  anatomyTailMatches(path, ["Contents", "Library", "SystemExtensions", "*"]);

const isDeclaringApplication = ({ role, layout }: Bundle): boolean =>
  layout === "macos-deep" && APPLICATION_ROLES.has(role);

export const appleDeclarationRequests = (
  graph: AppleGraph,
): AppleDeclarationRequests => {
  const metadata = infoPlistRequests(graph);
  const plists = graph.bundles.flatMap((bundle) => {
    const plist =
      bundle.info_plist_path === null
        ? undefined
        : metadata.get(bundle.info_plist_path);
    return plist !== undefined &&
      (bundle.role === "xpc-service" ||
        bundle.role === "login-item" ||
        isSystemExtension(bundle) ||
        isDeclaringApplication(bundle))
      ? [plist]
      : [];
  });
  return {
    plists: [
      ...plists,
      ...graph.components.launchd_plists.map(({ path, sha256 }) => ({
        path,
        sha256,
      })),
    ],
    helpers: graph.components.privileged_helpers.map(({ path, sha256 }) => ({
      path,
      sha256,
    })),
  };
};

interface AppleRelationshipFacts {
  readonly graph: AppleGraph;
  readonly files: ReadonlySet<string>;
  readonly symlinks: ReadonlySet<string>;
  readonly inventoryComplete: boolean;
  readonly declarations: AppleDeclarations;
}

export interface AppleRelationshipFindings {
  readonly relationships: AppleRelationship[];
  readonly unresolved: readonly string[];
}

export const appleRelationships = (
  facts: AppleRelationshipFacts,
): AppleRelationshipFindings => {
  const info = new BundleInformation(facts);
  const helpers = privilegedHelpers(facts, info);
  const relationships = [
    ...facts.graph.components.launchd_plists.flatMap((plist) =>
      launchdJob(facts, plist),
    ),
    ...facts.graph.bundles.flatMap((bundle): AppleRelationship[] => {
      if (bundle.role === "xpc-service") return [xpcService(info, bundle)];
      if (bundle.role === "login-item") return [loginItem(info, bundle)];
      return isSystemExtension(bundle) ? [systemExtension(info, bundle)] : [];
    }),
    ...helpers.relationships,
  ];
  return { relationships, unresolved: helpers.unresolved };
};

class BundleInformation {
  readonly #requests: ReturnType<typeof infoPlistRequests>;

  constructor(private readonly facts: AppleRelationshipFacts) {
    this.#requests = infoPlistRequests(facts.graph);
  }

  read(edge: EdgeReader, bundle: Bundle): PropertyListFields | undefined {
    const { info_plist_path: path } = bundle;
    const request = path === null ? undefined : this.#requests.get(path);
    return request === undefined
      ? edge.unknown(`${bundle.path} has no readable Info.plist.`)
      : edge.source(request, this.facts.declarations.plists.get(request.path));
  }
}

const inBundle = (bundle: string, path: string): string =>
  bundle === "." ? path : `${bundle}/${path}`;

const ancestor = (path: string, levels: number): string => {
  let current = path;
  for (let level = 0; level < levels; level++) current = parentPath(current);
  return current === "" ? "." : current;
};

const machServiceEdges = (
  from: string,
  names: readonly string[] | null,
  { sources }: EdgeFacts,
): AppleRelationship[] =>
  (names ?? []).map((name) => ({
    kind: "mach-service",
    from_path: from,
    to_path: null,
    service_name: name,
    status: "declared",
    problems: [],
    malformed_values: [],
    sources: sources
      .filter(({ fields }) => fields.mach_services !== undefined)
      .map((source) => ({
        ...source,
        fields: { service_name: [...source.fields.mach_services!, name] },
      })),
  }));

const withoutMachServices = (facts: EdgeFacts): EdgeFacts => ({
  ...facts,
  sources: facts.sources.map((source) => {
    const { mach_services: _, ...fields } = source.fields;
    return { ...source, fields };
  }),
});

const launchdJob = (
  facts: AppleRelationshipFacts,
  plist: AppleGraph["components"]["launchd_plists"][number],
): AppleRelationship[] => {
  const { path, sha256, domain } = plist;
  const owner = ancestor(path, 4);
  const edge = new EdgeReader();
  const fields = edge.source(
    { path, sha256 },
    facts.declarations.plists.get(path),
  );
  const declared = {
    label: fields?.get("label", "Label", isText) ?? null,
    bundle_program:
      fields?.get("bundle_program", "BundleProgram", isText) ?? null,
    program: fields?.get("program", "Program", isText) ?? null,
    program_arguments:
      fields?.get("program_arguments", "ProgramArguments", isTextList) ?? null,
    associated_bundle_identifiers:
      fields?.textOrList(
        "associated_bundle_identifiers",
        "AssociatedBundleIdentifiers",
      ) ?? null,
  };
  const services = fields?.names("mach_services", "MachServices") ?? null;
  const observed = edge.facts();
  return [
    {
      kind: "launchd-job",
      from_path: owner,
      to_path: path,
      domain,
      ...declared,
      program_target: programTarget(facts, owner, declared),
      ...withoutMachServices(observed),
    },
    ...machServiceEdges(path, services, observed),
  ];
};

const passesSymlink = (
  path: string,
  symlinks: ReadonlySet<string>,
): boolean => {
  if (symlinks.size === 0) return false;
  const walked: string[] = [];
  for (const component of path.split("/")) {
    if (component === "" || component === ".") continue;
    if (component === "..") {
      if (walked.pop() === undefined) return false;
      continue;
    }
    walked.push(component);
    if (symlinks.has(walked.join("/"))) return true;
  }
  return false;
};

type LaunchdJob = z.infer<typeof launchdJobSchema>;

const programTarget = (
  { files, symlinks, inventoryComplete }: AppleRelationshipFacts,
  owner: string,
  declared: Pick<
    LaunchdJob,
    "bundle_program" | "program" | "program_arguments"
  >,
): LaunchdJob["program_target"] => {
  const { bundle_program: relative } = declared;
  const program = declared.program ?? declared.program_arguments?.[0] ?? "";
  if (relative === null || relative === "")
    return program === ""
      ? null
      : {
          key: declared.program === null ? "ProgramArguments" : "Program",
          resolution: posix.isAbsolute(program)
            ? "outside-inventory"
            : "unknown",
          path: program,
        };
  const inside = posix.normalize(relative);
  const outside =
    posix.isAbsolute(inside) || inside === ".." || inside.startsWith("../");
  const literal = inBundle(owner, relative).normalize("NFC");
  const path = posix.normalize(literal);
  const linked =
    !posix.isAbsolute(relative) && passesSymlink(literal, symlinks);
  return {
    key: "BundleProgram",
    resolution: linked
      ? "symlink"
      : outside
        ? "outside-inventory"
        : files.has(path)
          ? "inventoried"
          : inventoryComplete
            ? "missing"
            : "unknown",
    path: linked ? literal : outside ? relative : path,
  };
};

const xpcService = (
  info: BundleInformation,
  bundle: Bundle,
): AppleRelationship => {
  const edge = new EdgeReader();
  const fields = info.read(edge, bundle);
  const name =
    fields?.get("service_name", "CFBundleIdentifier", isText) ?? null;
  const service = fields?.nested("service", "XPCService") ?? null;
  const type = service?.get("service_type", "ServiceType", isText) ?? null;
  return {
    kind: "xpc-service",
    from_path: bundle.parent_path,
    to_path: bundle.path,
    service_name: name,
    service_type: type,
    service_type_documented:
      type === null ? null : type === DOCUMENTED_SERVICE_TYPE,
    run_loop_type: service?.get("run_loop_type", "RunLoopType", isText) ?? null,
    join_existing_session:
      service?.get("join_existing_session", "JoinExistingSession", isFlag) ??
      null,
    environment_variable_names:
      service?.names("environment_variable_names", "EnvironmentVariables") ??
      null,
    ...edge.facts(),
  };
};

const loginItem = (
  info: BundleInformation,
  bundle: Bundle,
): AppleRelationship => {
  const edge = new EdgeReader();
  const identifier =
    info
      .read(edge, bundle)
      ?.get("bundle_identifier", "CFBundleIdentifier", isText) ?? null;
  return {
    kind: "login-item",
    from_path: bundle.parent_path,
    to_path: bundle.path,
    bundle_identifier: identifier,
    ...edge.facts(),
  };
};

const systemExtension = (
  info: BundleInformation,
  bundle: Bundle,
): AppleRelationship => {
  const edge = new EdgeReader();
  const identifier =
    info
      .read(edge, bundle)
      ?.get("bundle_identifier", "CFBundleIdentifier", isText) ?? null;
  const name = posix.basename(bundle.path);
  return {
    kind: "system-extension",
    from_path: bundle.parent_path,
    to_path: bundle.path,
    bundle_identifier: identifier,
    file_name_check: checked(
      identifier,
      name.slice(0, -posix.extname(name).length),
    ),
    ...edge.facts(),
  };
};

const checked = (
  declared: string | null,
  expected: string,
): z.infer<typeof check> =>
  declared === null
    ? "unknown"
    : declared.normalize("NFC") === expected.normalize("NFC")
      ? "matched"
      : "mismatched";

const helperKey = (bundle: string, name: string): string =>
  compositeKey([bundle, name.normalize("NFC")]);

const privilegedHelpers = (
  facts: AppleRelationshipFacts,
  info: BundleInformation,
): AppleRelationshipFindings => {
  const { graph } = facts;
  const unresolved: string[] = [];
  const helpers = new Map(
    inventoriedHelpers(graph).map((helper) => [
      helperKey(ancestor(helper.path, 4), posix.basename(helper.path)),
      helper,
    ]),
  );
  const applications = graph.bundles.filter(isDeclaringApplication);
  const edges: AppleRelationship[] = [];
  const linked = new Set<string>();
  const readable = new Set<string>();
  for (const bundle of applications) {
    const probe = new EdgeReader();
    const names = info
      .read(probe, bundle)
      ?.names("entries", "SMPrivilegedExecutables");
    const { status, problems } = probe.facts();
    if (status === "declared") readable.add(bundle.path);
    else unresolved.push(...problems);
    for (const name of names ?? []) {
      const edge = new EdgeReader();
      const requirement =
        info
          .read(edge, bundle)
          ?.nested("entries", "SMPrivilegedExecutables")
          ?.get("helper_requirement", name, isText) ?? null;
      const helper = helpers.get(helperKey(bundle.path, name));
      if (helper !== undefined) linked.add(helper.path);
      edges.push(
        ...helperEdges(facts, edge, {
          from: bundle.path,
          name,
          requirement,
          entry: "present",
          helper,
        }),
      );
    }
  }
  for (const helper of helpers.values()) {
    if (linked.has(helper.path)) continue;
    const owner = ancestor(helper.path, 4);
    const edge = new EdgeReader();
    const entry = readable.has(owner) ? "missing" : "unknown";
    if (entry === "unknown")
      edge.unknown(`The SMPrivilegedExecutables of ${owner} are unknown.`);
    edges.push(
      ...helperEdges(facts, edge, {
        from: owner,
        name: posix.basename(helper.path),
        requirement: null,
        entry,
        helper,
      }),
    );
  }
  return { relationships: edges, unresolved };
};

interface Helper {
  readonly path: string;
  readonly sha256: string | null;
}

const inventoriedHelpers = ({
  components,
  unavailable_components: unavailable,
}: AppleGraph): Helper[] => [
  ...components.privileged_helpers,
  ...unavailable.filter(({ path }) => isPrivilegedHelperPath(path)),
];

const helperEdges = (
  { symlinks, declarations, inventoryComplete }: AppleRelationshipFacts,
  edge: EdgeReader,
  link: {
    readonly from: string;
    readonly name: string;
    readonly requirement: string | null;
    readonly entry: z.infer<typeof presence>;
    readonly helper: Helper | undefined;
  },
): AppleRelationship[] => {
  const { helper } = link;
  const read =
    helper === undefined ? undefined : declarations.helpers.get(helper.path);
  const unfollowed =
    helper === undefined
      ? findWithinRoot(
          inBundle(
            link.from,
            `Contents/Library/LaunchServices/${link.name}`,
          ).normalize("NFC"),
          symlinks,
        )
      : null;
  if (unfollowed !== null)
    edge.unknown(
      `${unfollowed} is a symbolic link that was not followed, so the helper file is unknown.`,
    );
  if (helper !== undefined && read?.kind !== "read")
    edge.unknown(
      `${helper.path}: ${read?.reason ?? (helper.sha256 === null ? "The inventory could not read this file." : "it was not read.")}`,
    );
  const embedded =
    typeof helper?.sha256 !== "string" || read?.kind !== "read"
      ? undefined
      : embeddedDeclarations(
          edge,
          { path: helper.path, sha256: helper.sha256 },
          read.slices,
        );
  const common = embedded?.common;
  const observed = edge.facts();
  return [
    {
      kind: "privileged-helper",
      from_path: link.from,
      to_path: helper?.path ?? null,
      helper_name: link.name,
      helper_file:
        helper !== undefined
          ? "present"
          : inventoryComplete && unfollowed === null
            ? "missing"
            : "unknown",
      application_entry: link.entry,
      helper_requirement: link.requirement,
      client_requirements: common?.client_requirements ?? null,
      label: common?.label ?? null,
      label_check: checked(common?.label ?? null, link.name),
      slices: embedded?.slices ?? null,
      ...withoutMachServices(observed),
    },
    ...(helper === undefined
      ? []
      : machServiceEdges(helper.path, common?.mach_services ?? null, observed)),
  ];
};

interface EmbeddedValues {
  readonly label: string | null;
  readonly client_requirements: string[] | null;
  readonly mach_services: string[] | null;
}

const embeddedDeclarations = (
  edge: EdgeReader,
  helper: AppleDeclarationRequest,
  slices: readonly AppleHelperSlice[],
): {
  readonly common?: EmbeddedValues;
  readonly slices?: (EmbeddedValues & { architecture: string })[];
} => {
  const [first] = slices;
  if (first === undefined) {
    edge.unknown(`${helper.path} has no readable slice.`);
    return {};
  }
  const agree = slices.every((slice) =>
    equalJsonValues(
      slice.plists as unknown as JsonValue,
      first.plists as unknown as JsonValue,
    ),
  );
  const values = (slice: AppleHelperSlice, architectures: string[]) => {
    const fields = (plist: AppleHelperPlist) => {
      const read = slice.plists[plist];
      const name = APPLE_HELPER_SECTIONS[plist];
      return read.kind === "absent"
        ? edge.note(
            `${helper.path} (${architectures.join(", ")}) has no ${name} section.`,
          )
        : edge.source({ path: helper.path, sha256: helper.sha256 }, read, {
            name,
            basis: "toolchain-convention",
            architectures,
          });
    };
    const information = fields("info");
    const launchd = fields("launchd");
    return {
      label: launchd?.get("label", "Label", isText) ?? null,
      client_requirements:
        information?.get(
          "client_requirements",
          "SMAuthorizedClients",
          isTextList,
        ) ?? null,
      mach_services: launchd?.names("mach_services", "MachServices") ?? null,
    };
  };
  if (agree)
    return {
      common: values(
        first,
        slices.map(({ architecture }) => architecture),
      ),
    };
  edge.note(
    `The slices of ${helper.path} embed different property lists, so no value describes the whole file.`,
  );
  return {
    slices: slices.map((slice) => ({
      architecture: slice.architecture,
      ...values(slice, [slice.architecture]),
    })),
  };
};

export const appleRelationshipLimitations = ({
  relationships,
  unresolved,
}: AppleRelationshipFindings): {
  readonly complete: boolean;
  readonly limitations: string[];
} => {
  const incomplete = relationships.filter(
    ({ status }) => status !== "declared",
  );
  const problems = new Set([
    ...unresolved,
    ...incomplete.flatMap((edge) => edge.problems),
  ]);
  const helpers = relationships.some(
    ({ kind }) => kind === "privileged-helper",
  );
  const limitations = [
    ...problems,
    ...(relationships.length === 0
      ? []
      : [
          "Relationships are declarations stored in the bundle, not observed launchd state, registration, user approval or connections.",
        ]),
    ...(helpers
      ? [
          "Requirement strings are reported as written; their syntax was not checked and they were not evaluated against a signature.",
          "Helper property lists were read from Mach-O sections named by toolchain convention; Apple's documentation does not name those sections.",
        ]
      : []),
  ];
  return {
    complete: incomplete.length === 0 && unresolved.length === 0,
    limitations,
  };
};
