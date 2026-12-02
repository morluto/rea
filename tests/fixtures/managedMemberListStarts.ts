import { buildManagedPeFixture } from "../../src/dotnet/ManagedPe.fixture.js";
import { readManagedFixtureMetadataLayout } from "../../src/dotnet/ManagedPeMetadata.fixture.js";
import { readTypeDefinitionRowFacts } from "../../src/domain/managed/managedTypeDefinitionRows.js";

/** Select TypeDef list coordinates while retaining the fixture's readable member rows. */
export const managedMemberListStartsFixture = (
  fields: readonly number[],
  methods: readonly number[],
): Buffer => {
  if (fields.length === 0 || fields.length !== methods.length)
    throw new Error("Each fixture TypeDef needs both list coordinates");
  const bytes = buildManagedPeFixture({
    additionalEmptyTypes: fields.length - 1,
  });
  const layout = readManagedFixtureMetadataLayout(bytes);
  for (const [index, field] of fields.entries()) {
    const row = readTypeDefinitionRowFacts(bytes, layout, index + 1);
    bytes.writeUInt16LE(field, row.fieldListOffset);
    bytes.writeUInt16LE(methods[index]!, row.methodListOffset);
  }
  return bytes;
};
