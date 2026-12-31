import { expect, it } from "vitest";
import { drafts, validatorFor } from "./advertisedSchemaValidator.fixture.js";
import { toolContract } from "./toolContracts.js";
import { toolInputSchemaWithMetadata } from "./toolSchemaMetadata.js";

const dialects = drafts.map((target) => ({
  target,
  ajv: validatorFor(target, { validateFormats: false }),
}));

const web = {
  cdp_endpoint: "http://127.0.0.1:9222",
  target_id: "page",
  allowed_origins: ["https://example.test"],
};
const routesView = { kind: "javascript-routes", collection: "routes" };
const beamView = { kind: "beam", collection: "exports", fields: ["function"] };
const pycView = {
  kind: "python-pyc",
  collection: "code_objects",
  fields: ["name"],
};

const beamSelectors = [
  [{ fields: ["name"] }, false],
  [{ modules: ["erlang"] }, false],
  [{ collection: "imports", modules: ["erlang"] }, true],
  [{ collection: "chunks", fields: ["payload"] }, true],
  [{ collection: "atoms", fields: ["index", "name"] }, true],
  [{ collection: "lambdas", fields: ["free_vars"] }, true],
] as const;

it.each([
  ["inspect_erlang_beam", { path: "/tmp/module.beam" }, beamView],
  ["inspect_python_pyc", { path: "/tmp/module.pyc" }, pycView],
  [
    "analyze_javascript_application",
    { input_path: "/tmp/application" },
    routesView,
  ],
  ["analyze_web_bundle", web, routesView],
] as const)(
  "advertises the accepted delivery combinations for %s in both drafts",
  (name, base, view) => {
    const contract = toolContract(name);
    const schema =
      toolInputSchemaWithMetadata(contract)["~standard"].jsonSchema;
    const validators = dialects.map(({ target, ajv }) => {
      const projected = schema.input({ target });
      expect(ajv.validateSchema(projected), target).toBe(true);
      expect(projected, target).toMatchObject({
        type: "object",
        if: { required: ["detail"] },
      });
      for (const key of ["anyOf", "oneOf", "allOf"])
        expect(projected, target).not.toHaveProperty(key);
      return { target, validate: ajv.compile(projected) };
    });
    const check = (delivery: object, valid: boolean) => {
      const input = { ...base, ...delivery };
      expect(
        contract.inputSchema.safeParse(input).success,
        JSON.stringify(input),
      ).toBe(valid);
      for (const { target, validate } of validators)
        expect(
          validate(input),
          JSON.stringify({ target, input, errors: validate.errors }),
        ).toBe(valid);
    };
    check({}, true);
    check({ detail: "complete" }, true);
    check({ detail: "summary" }, true);
    check({ detail: "summary", view }, true);
    check({ view }, false);
    check({ detail: "complete", view }, false);
    check({ detail: "summary", view, unexpected: true }, false);
    const bytecode =
      name === "inspect_erlang_beam" || name === "inspect_python_pyc";
    check(
      {
        detail: "summary",
        view: { ...view, kind: bytecode ? "native-exports" : "other" },
      },
      false,
    );
    if (bytecode) {
      check(
        {
          detail: "summary",
          view: { ...view, names: [], fields: [], indices: [] },
        },
        true,
      );
      check(
        { detail: "summary", view: { ...view, fields: ["missing"] } },
        false,
      );
    }
    if (name === "inspect_erlang_beam")
      for (const [selector, valid] of beamSelectors)
        check({ detail: "summary", view: { ...beamView, ...selector } }, valid);
  },
);

it("binds JavaScript examples to the tool accepting each selector", () => {
  const producer = toolContract("analyze_javascript_application");
  const reader = toolContract("inspect_analysis_view");
  const routes = producer.examples.find(({ input }) => "view" in input);
  if (routes === undefined) throw new Error("Missing route example");
  expect(routes.input).toMatchObject({ detail: "summary", view: routesView });
  expect(producer.inputSchema.safeParse(routes.input).success).toBe(true);
  const handoff = producer.description.indexOf(reader.name);
  expect(handoff).toBeGreaterThan(0);
  expect(producer.description.slice(0, handoff)).toContain(
    JSON.stringify(routes.input),
  );
  for (const kind of ["javascript-facts", "javascript-fact-groups"]) {
    const example = reader.examples.find(
      ({ input }) =>
        "view" in input &&
        input.view.kind === kind &&
        producer.description.includes(JSON.stringify(input.view), handoff),
    );
    if (example === undefined || !("view" in example.input))
      throw new Error(`Missing ${reader.name} example for ${kind}`);
    expect(reader.inputSchema.safeParse(example.input).success).toBe(true);
    expect(
      producer.inputSchema.safeParse({
        ...routes.input,
        view: example.input.view,
      }).success,
    ).toBe(false);
  }
});

it.each([{ detail: "complete" }, { detail: "summary", view: routesView }])(
  "preserves web deadline validation through $detail delivery",
  (delivery) => {
    const contract = toolContract("analyze_web_bundle");

    const invalid = contract.inputSchema.safeParse({
      ...web,
      ...delivery,
      analysis_timeout_ms: 40_000,
      total_analysis_timeout_ms: 30_000,
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success)
      expect(invalid.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["analysis_timeout_ms"] }),
        ]),
      );
    const deadlines = {
      command_timeout_ms: 2_000,
      analysis_timeout_ms: 10_000,
      total_analysis_timeout_ms: 20_000,
      source_map_fetch_timeout_ms: 3_000,
    };
    expect(
      contract.inputSchema.parse({ ...web, ...delivery, ...deadlines }),
    ).toMatchObject({ ...delivery, ...deadlines });
  },
);
