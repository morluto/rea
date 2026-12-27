import assert from "node:assert/strict";

export const assertSettledIdaDossier = (settled, dossier) => {
  assert.equal(settled.procedure.address, dossier.procedure.address);
  assert.equal(settled.procedure.name, dossier.procedure.name);
  assert.equal(settled.pseudocode, dossier.pseudocode);
};

export const assertIdaToolValue = (
  name,
  value,
  { dossier, settled, expectedString, expectedXref },
) => {
  switch (name) {
    case "list_procedures":
    case "search_procedures":
      assert.ok(
        value.some(
          (item) =>
            item.address === dossier.procedure.address &&
            item.value === dossier.procedure.name,
        ),
        `${name} omitted the resolved procedure.`,
      );
      break;
    case "procedure_address":
      assert.equal(value, dossier.procedure.address);
      break;
    case "procedure_assembly":
      assert.equal(value, settled.assembly.join("\n"));
      break;
    case "procedure_pseudo_code":
      assert.equal(value, dossier.pseudocode);
      break;
    case "procedure_callees":
      assert.deepEqual(
        [...value].sort(),
        dossier.callees.map((item) => item.address).sort(),
      );
      break;
    case "read_function_instructions":
      assert.deepEqual(value.procedure.address, dossier.procedure.address);
      assert.deepEqual(value.instructions, settled.assembly);
      break;
    case "list_strings":
    case "search_strings":
      if (expectedString !== undefined)
        assert.ok(
          value.some((item) => item.value.includes(expectedString)),
          `${name} omitted the expected literal.`,
        );
      break;
    case "xrefs":
      if (expectedXref !== undefined)
        assert.ok(
          value.includes(expectedXref),
          "xrefs omitted the expected source address.",
        );
      break;
  }
};
