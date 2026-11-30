import { z } from "zod";

import { webRuntimeCommandTimeoutSchema } from "./browserDeadline.js";
import {
  browserScenarioActionSchema,
  BROWSER_SCENARIO_START_STEP_ID,
  browserScenarioBrowserSchema,
  browserScenarioCaptureSchema,
  browserScenarioEnvironmentSchema,
  browserScenarioSecretSchema,
  browserScenarioStorageSchema,
  browserScenarioUrlSchema,
  HEADER_FIELD_VALUE,
  type BrowserScenarioAction,
  type BrowserScenarioUrl,
  type BrowserScenarioValue,
  SAVED_URL_PLACEHOLDER,
  savedPlaceholderNames,
  validBasicCredentialUsername,
} from "./browserScenarioValues.js";
import { isTransportCredentialHeader } from "./explicitSensitiveValues.js";
import type { JsonValue } from "./jsonValue.js";

export const browserScenarioInputSchema = z.strictObject({
  browser: browserScenarioBrowserSchema.describe(
    "Required launch/connect selection. Launch uses the selected executable and an owned temporary profile; connect uses one loopback CDP endpoint and target.",
  ),
  start_url: browserScenarioUrlSchema.describe(
    "Required initial HTTP(S) URL. Ordinary query values and fragments may be inline. Use structured query entries to supply declared secrets.",
  ),
  environment: browserScenarioEnvironmentSchema,
  actions: z
    .array(browserScenarioActionSchema)
    .min(1)
    .describe("Required sequence of explicit browser actions."),
  storage: browserScenarioStorageSchema,
  secrets: z
    .array(browserScenarioSecretSchema)
    .default([])
    .describe(
      "Optional environment-variable references for values used in actions, URLs, storage, or replay, and for redacting matching observed text. Secret values are never supplied inline.",
    ),
  capture: browserScenarioCaptureSchema,
  command_timeout_ms: webRuntimeCommandTimeoutSchema,
});

type ScenarioShape = z.infer<typeof browserScenarioInputSchema>;

const addIssue = (
  context: z.RefinementCtx,
  path: PropertyKey[],
  message: string,
): void => context.addIssue({ code: "custom", path, message });

const assertUnique = (
  values: readonly string[],
  path: PropertyKey[],
  label: string,
  context: z.RefinementCtx,
): void => {
  if (new Set(values).size !== values.length)
    addIssue(context, path, `${label} must be unique`);
};

const secretReferencesInValue = (
  value: BrowserScenarioValue | undefined,
): readonly string[] => (value?.source === "secret" ? [value.secret_id] : []);

/** A request step's header values, with Basic credentials as their two parts. */
const headerValues = (
  action: Extract<BrowserScenarioAction, { action: "request" }>,
) =>
  action.headers.flatMap(({ value }) =>
    value.source === "basic_credentials" ? value.parts : [value],
  );

/** Every string in a JSON value, at any depth. */
const jsonStrings = (value: JsonValue | undefined): readonly string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (value !== null && typeof value === "object")
    return Object.values(value).flatMap(jsonStrings);
  return [];
};

/** The saved values a step sends: `{saved:name}` in a request path, JSON string or goto URL, and saved header values and credential parts. */
const sentSavedNames = (action: BrowserScenarioAction): readonly string[] => {
  if (action.action === "goto")
    return savedPlaceholderNames(action.destination.url, SAVED_URL_PLACEHOLDER);
  if (action.action !== "request") return [];
  return [
    ...[action.path, ...jsonStrings(action.json)].flatMap((text) =>
      savedPlaceholderNames(text),
    ),
    ...headerValues(action).flatMap((value) =>
      value.source === "saved" ? [value.name] : [],
    ),
  ];
};

/** The names a step saves: a request's `save`, or a UI step's `save_response`. */
const savedNames = (action: BrowserScenarioAction): readonly string[] =>
  action.action === "request"
    ? action.save.map(({ name }) => name)
    : (action.action === "click" || action.action === "press") &&
        action.save_response !== undefined
      ? action.save_response.save.map(({ name }) => name)
      : [];

const destinationSecretReferences = (
  destination: BrowserScenarioUrl,
): readonly string[] =>
  destination.query.flatMap(({ value }) => secretReferencesInValue(value));

const actionSecretReferences = (
  action: BrowserScenarioAction,
): readonly string[] => {
  if (action.action === "fill" || action.action === "select_option")
    return secretReferencesInValue(action.value);
  if (action.action === "goto")
    return destinationSecretReferences(action.destination);
  if (action.action === "request")
    return [
      ...action.query.flatMap(({ value }) => secretReferencesInValue(value)),
      ...headerValues(action).flatMap((value) =>
        value.source === "secret" ? [value.secret_id] : [],
      ),
    ];
  return [];
};

/** Each saved value a step sends was saved by an earlier step. */
const validateSavedValues = (
  scenario: ScenarioShape,
  context: z.RefinementCtx,
): void => {
  const saved = new Set<string>();
  scenario.actions.forEach((action, index) => {
    for (const name of new Set(sentSavedNames(action)))
      if (!saved.has(name))
        addIssue(
          context,
          ["actions", index],
          `Step ${action.step_id} sends saved value ${name}, which no earlier step saves`,
        );
    for (const name of savedNames(action)) saved.add(name);
  });
};

/** An authentication scheme and its separating spaces, with no credential text. */
const CREDENTIAL_HEADER_PREFIX = /^[!#$%&'*+.^_`\x7C~0-9A-Za-z\x2D]+ +$/u;

/** Request steps stay on the start origin and send a body only with methods that carry one. */
const validateRequestSteps = (
  scenario: ScenarioShape,
  context: z.RefinementCtx,
): void => {
  const origin = new URL(scenario.start_url.url).origin;
  scenario.actions.forEach((action, index) => {
    if (action.action !== "request") return;
    const resolved = URL.parse(action.path, origin);
    if (resolved === null)
      addIssue(
        context,
        ["actions", index, "path"],
        "The request step path is not a URL path the browser can resolve",
      );
    else if (resolved.origin !== origin)
      addIssue(
        context,
        ["actions", index, "path"],
        `Request steps must stay on the start URL's origin ${origin}`,
      );
    if (
      action.json !== undefined &&
      (action.method === "GET" || action.method === "HEAD")
    )
      addIssue(
        context,
        ["actions", index, "json"],
        `A ${action.method} request step cannot send a body`,
      );
    const names = new Set<string>();
    action.headers.forEach((header, position) => {
      const name = header.name.toLowerCase();
      if (names.has(name))
        addIssue(
          context,
          ["actions", index, "headers", position, "name"],
          `Request step headers name ${header.name} more than once`,
        );
      names.add(name);
      if (
        header.value.source === "literal" &&
        !HEADER_FIELD_VALUE.test(header.value.value)
      )
        addIssue(
          context,
          ["actions", index, "headers", position, "value", "value"],
          "A header value cannot carry line breaks or control characters",
        );
      const username =
        header.value.source === "basic_credentials"
          ? header.value.parts[0]
          : undefined;
      if (
        username?.source === "literal" &&
        !validBasicCredentialUsername(username.value)
      )
        addIssue(
          context,
          ["actions", index, "headers", position, "value", "parts", 0, "value"],
          "A Basic username cannot contain a colon, which separates the username from the password",
        );
      // Evidence records literals as written, so a password must come from a reference.
      const password =
        header.value.source === "basic_credentials"
          ? header.value.parts[1]
          : undefined;
      if (password?.source === "literal" && password.value !== "")
        addIssue(
          context,
          ["actions", index, "headers", position, "value", "parts", 1],
          "Basic credentials take their password from a declared secret, a saved value, a cookie or local storage, not a literal",
        );
      // Evidence records literals as written, so a transport credential must come from a reference.
      if (
        isTransportCredentialHeader(header.name) &&
        header.value.source === "literal" &&
        header.value.value !== ""
      )
        addIssue(
          context,
          ["actions", index, "headers", position, "value"],
          `${header.name} takes its value from a declared secret, a saved value, a cookie or local storage, not a literal`,
        );
      // The prefix is recorded as written too, so it can only name the scheme.
      if (
        isTransportCredentialHeader(header.name) &&
        header.prefix !== undefined &&
        header.prefix !== "" &&
        !CREDENTIAL_HEADER_PREFIX.test(header.prefix)
      )
        addIssue(
          context,
          ["actions", index, "headers", position, "prefix"],
          `${header.name} takes a scheme-only prefix, such as "Bearer "; the credential itself must come from the value reference`,
        );
    });
  });
};

/** Cookie seeds carry transport credentials, which Evidence would record as written. */
const validateCookieSeeds = (
  scenario: ScenarioShape,
  context: z.RefinementCtx,
): void => {
  scenario.storage.cookies.forEach((cookie, index) => {
    if (cookie.value.source === "literal" && cookie.value.value !== "")
      addIssue(
        context,
        ["storage", "cookies", index, "value"],
        "Cookie seeds take their value from a declared secret, not a literal",
      );
  });
};

function* storageSecretReferences(scenario: ScenarioShape): Generator<string> {
  for (const cookie of scenario.storage.cookies) {
    yield* secretReferencesInValue(cookie.value);
    yield* destinationSecretReferences(cookie.destination);
  }
  for (const collection of ["local_storage", "session_storage"] as const)
    for (const storage of scenario.storage[collection])
      for (const entry of storage.entries)
        yield* secretReferencesInValue(entry.value);
}

const validateSecretReferences = (
  scenario: ScenarioShape,
  references: ReadonlySet<string>,
  context: z.RefinementCtx,
): void => {
  const declared = new Set(scenario.secrets.map(({ secret_id: id }) => id));
  for (const reference of references)
    if (!declared.has(reference))
      addIssue(
        context,
        ["secrets"],
        `Secret reference ${reference} is not declared`,
      );
};

const validateBrowserScenario = (
  scenario: ScenarioShape,
  context: z.RefinementCtx,
): void => {
  assertUnique(
    scenario.actions.map(({ step_id: id }) => id),
    ["actions"],
    "Action step IDs",
    context,
  );
  const reservedIndex = scenario.actions.findIndex(
    ({ step_id: id }) => id === BROWSER_SCENARIO_START_STEP_ID,
  );
  if (reservedIndex !== -1)
    addIssue(
      context,
      ["actions", reservedIndex, "step_id"],
      "Action step IDs must not reuse the reserved initial step identity",
    );
  assertUnique(
    scenario.secrets.map(({ secret_id: id }) => id),
    ["secrets"],
    "Secret IDs",
    context,
  );
  assertUnique(
    scenario.secrets.map(({ environment_variable: name }) => name),
    ["secrets"],
    "Secret environment variables",
    context,
  );

  validateRequestSteps(scenario, context);
  validateCookieSeeds(scenario, context);
  validateSavedValues(scenario, context);
  // Reference identity is global; source uses remain in the parsed scenario.
  const references = new Set(scenario.actions.flatMap(actionSecretReferences));
  for (const reference of destinationSecretReferences(scenario.start_url))
    references.add(reference);
  for (const reference of storageSecretReferences(scenario))
    references.add(reference);
  validateSecretReferences(scenario, references, context);
};

/** Strict provider-neutral contract for one controlled browser scenario. */
export const browserScenarioSchema = browserScenarioInputSchema.superRefine(
  validateBrowserScenario,
);
export type BrowserScenario = z.infer<typeof browserScenarioSchema>;
