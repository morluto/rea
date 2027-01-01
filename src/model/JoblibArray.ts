import type {
  EmbeddedPickleData,
  PickleCall,
  PickleNode,
} from "../domain/pickle/PickleWalker.js";
import { calleeName, exactInt } from "../domain/pickle/PickleWalker.js";
import { unsupportedInput } from "../domain/parseFailure.js";
import { MODEL_FORMAT, modelCapacityFailure } from "./ModelFormat.js";
import {
  boundedProduct,
  counts,
  text,
  tupleItems,
} from "./PickleInspection.js";

const ARRAY_WRAPPERS = new Set([
  "joblib.numpy_pickle.NumpyArrayWrapper",
  "sklearn.externals.joblib.numpy_pickle.NumpyArrayWrapper",
]);
const STRING_DTYPE = "numpy._core._internal._convert_to_stringdtype_kwargs";
const WRAPPER_FIELDS = 16;
const NUMPY_MAXIMUM_DIMENSIONS = 64;
const MAXIMUM_PADDING = 256;
const DTYPE_HAS_OBJECT = 1n;

const readDtype = (
  node: PickleNode | undefined,
): { readonly itemsize: bigint; readonly hasObject: boolean } | undefined => {
  if (node?.kind !== "call") return undefined;
  const callable = calleeName(node.callable);
  if (callable === STRING_DTYPE) return { itemsize: 0n, hasObject: true };
  if (callable !== "numpy.dtype") return undefined;
  const state = tupleItems(node.states.at(-1));
  const declared = exactInt(state?.[5]);
  const flags = exactInt(state?.[7]);
  if (declared === undefined || flags === undefined) return undefined;
  const code = /^[a-zA-Z]([0-9]{1,4})$/u.exec(
    text(tupleItems(node.args)?.[0]) ?? "",
  )?.[1];
  const itemsize =
    declared >= 0n ? declared : code === undefined ? undefined : BigInt(code);
  return itemsize === undefined
    ? undefined
    : { itemsize, hasObject: (flags & DTYPE_HAS_OBJECT) !== 0n };
};

export const joblibArrayData = (
  built: PickleCall,
): EmbeddedPickleData | undefined => {
  const name = calleeName(built.callable);
  if (name === null || !ARRAY_WRAPPERS.has(name)) return undefined;
  const state = built.states.at(-1);
  const fields = new Map<string | undefined, PickleNode>(
    state?.kind === "dict" && state.entries.length <= WRAPPER_FIELDS
      ? state.entries.map(([key, value]) => [text(key), value])
      : [],
  );
  const dtype = readDtype(fields.get("dtype"));
  if (dtype?.hasObject === true) return { kind: "pickle" };
  const shape = counts(fields.get("shape"));
  if (
    dtype === undefined ||
    shape === undefined ||
    shape.length > NUMPY_MAXIMUM_DIMENSIONS
  )
    throw unsupportedInput(
      MODEL_FORMAT,
      `joblib array declared at file offset ${String(built.offset)} has a dtype or shape that does not state its size`,
      { offset: built.offset },
    );
  const length = boundedProduct(
    [...shape, dtype.itemsize],
    BigInt(Number.MAX_SAFE_INTEGER - MAXIMUM_PADDING),
  );
  if (length === null)
    throw modelCapacityFailure(
      "exact-offset",
      "joblib array length exceeds exact host offset precision",
    );
  const alignment = fields.get("numpy_array_alignment_bytes");
  return {
    kind: "raw",
    length: Number(length),
    padded: alignment !== undefined && alignment.kind !== "none",
  };
};
