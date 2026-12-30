import {
  IL2CPP_EARLY_V24_LAYOUTS,
  type Il2cppMetadata,
  type Il2cppMetadataSection,
  type IL2cppMetadataSectionName,
  type Il2cppEarlyV24Layout,
  type Il2cppMetadataVersion,
} from "../domain/il2cpp/il2cppMetadata.js";
import { Il2cppMetadataFormatFailure } from "./Il2cppMetadataFormat.js";

type IndexWidths = Omit<Il2cppMetadata["index_widths"], "type_width_source">;
type LayoutId = Il2cppMetadataVersion | Il2cppEarlyV24Layout;

interface LayoutTraits {
  readonly indexing: "fixed" | "counted";
  readonly typeIndices: 3 | 4 | 5;
  readonly returnParameterToken: boolean;
  readonly customAttributeIndices: "members" | "images" | "none";
  readonly rgctxRanges: boolean;
}

const FIXED_LAYOUT: LayoutTraits = {
  indexing: "fixed",
  typeIndices: 4,
  returnParameterToken: false,
  customAttributeIndices: "images",
  rgctxRanges: false,
};

const LAYOUTS: Readonly<Record<LayoutId, LayoutTraits>> = {
  "24.0": {
    ...FIXED_LAYOUT,
    typeIndices: 5,
    customAttributeIndices: "members",
    rgctxRanges: true,
  },
  "24.1": { ...FIXED_LAYOUT, typeIndices: 5, rgctxRanges: true },
  24: { ...FIXED_LAYOUT, typeIndices: 5 },
  27: FIXED_LAYOUT,
  29: FIXED_LAYOUT,
  31: { ...FIXED_LAYOUT, returnParameterToken: true },
  39: {
    ...FIXED_LAYOUT,
    indexing: "counted",
    typeIndices: 3,
    returnParameterToken: true,
  },
};

export const il2cppMetadataIndexing = (id: LayoutId) => LAYOUTS[id].indexing;

export const FIXED_INDEX_WIDTHS: Il2cppMetadata["index_widths"] = {
  type_definition: 4,
  generic_container: 4,
  parameter: 4,
  type: 4,
  type_width_source: "fixed-width-version",
};

const memberAttributeBytes = ({ customAttributeIndices }: LayoutTraits) =>
  customAttributeIndices === "members" ? 4 : 0;

export const il2cppMemberRecords = (type: number, id: LayoutId) => {
  const attribute = memberAttributeBytes(LAYOUTS[id]);
  return {
    fields: { bytes: 8 + type + attribute, type: 4 },
    properties: { bytes: 20 + attribute },
    events: { bytes: 20 + type + attribute },
    parameters: { bytes: 8 + type + attribute, type: 8 + attribute },
  };
};

export const il2cppMetadataRecords = (widths: IndexWidths, id: LayoutId) => {
  const traits = LAYOUTS[id];
  const attribute = memberAttributeBytes(traits);
  const typeContainer =
    8 +
    attribute +
    traits.typeIndices * widths.type +
    (traits.rgctxRanges ? 8 : 0);
  const memberStarts = typeContainer + widths.generic_container + 4;
  const returnType = 4 + widths.type_definition;
  const parameterStart =
    returnType + widths.type + (traits.returnParameterToken ? 4 : 0);
  const methodContainer = parameterStart + widths.parameter + attribute;
  const token =
    methodContainer + widths.generic_container + (traits.rgctxRanges ? 20 : 0);
  return {
    typeDefinitions: {
      bytes: memberStarts + 56,
      genericContainer: typeContainer,
      memberStarts,
    },
    images: {
      bytes:
        24 +
        2 * widths.type_definition +
        (traits.customAttributeIndices === "images" ? 8 : 0),
    },
    methods: {
      bytes: token + 12,
      returnType,
      parameterStart,
      genericContainer: methodContainer,
      token,
    },
    ...il2cppMemberRecords(widths.type, id),
  };
};

export type Il2cppMetadataRecords = ReturnType<typeof il2cppMetadataRecords>;

export const selectEarlyV24Layout = (
  section: (name: IL2cppMetadataSectionName) => Il2cppMetadataSection,
): Il2cppEarlyV24Layout => {
  const fitting = IL2CPP_EARLY_V24_LAYOUTS.filter((id) =>
    Object.entries(il2cppMetadataRecords(FIXED_INDEX_WIDTHS, id)).every(
      ([name, { bytes }]) =>
        section(name as keyof Il2cppMetadataRecords).size % bytes === 0,
    ),
  );
  const [selected] = fitting;
  if (selected === undefined || fitting.length > 1)
    throw new Il2cppMetadataFormatFailure(
      "unsupported-layout",
      `version 24 metadata with a 272-byte header is decoded for the ${IL2CPP_EARLY_V24_LAYOUTS.join(" and ")} record layouts; the record tables of this file fit ${selected === undefined ? "neither" : "both"}`,
    );
  return selected;
};
