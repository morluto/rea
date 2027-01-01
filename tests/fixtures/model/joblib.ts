import { op, pickle } from "./pytorch.js";

export const JOBLIB_160_DUMP = Buffer.from(
  "gASV3gAAAAAAAAB9lCiMBWNvZWZflIwTam9ibGliLm51bXB5X3BpY2tsZZSMEU51bXB5QXJyYXlXcmFwcGVylJOUKYGUfZQojAhzdWJjbGFzc5SMBW51bXB5lIwHbmRhcnJheZSTlIwFc2hhcGWUSwJLA4aUjAVvcmRlcpSMAUOUjAVkdHlwZZRoCIwFZHR5cGWUk5SMAmY0lImIh5RSlChLA4wBPJROTk5K/////0r/////SwB0lGKMCmFsbG93X21tYXCUiIwbbnVtcHlfYXJyYXlfYWxpZ25tZW50X2J5dGVzlEsQdWIG////////AAAAAAAAgD8AAABAAABAQAAAgEAAAKBAlVIAAAAAAAAAjAhjbGFzc2VzX5RoBCmBlH2UKGgHaApoC0sBhZRoDWgOaA9oEYwCTziUiYiHlFKUKEsDjAF8lE5OTkr/////Sv////9LP3SUYmgXiWgYSxB1YoAFlZIAAAAAAAAAjBZudW1weS5fY29yZS5tdWx0aWFycmF5lIwMX3JlY29uc3RydWN0lJOUjAVudW1weZSMB25kYXJyYXmUk5RLAIWUQwFilIeUUpQoSwFLAYWUaAOMBWR0eXBllJOUjAJPOJSJiIeUUpQoSwOMAXyUTk5OSv////9K/////0s/dJRiiV2UfZSMAWuUSwFzYXSUYi6VTwAAAAAAAACMB25faXRlcl+UaAQpgZR9lChoB2gKaAtLAYWUaA1oDmgPaBGMAmk0lImIh5RSlChLA2gVTk5OSv////9K/////0sAdJRiaBeIaBhLEHViB/////////8HAAAAdS4=",
  "base64",
);

const int32 = (value: number) => {
  const bytes = Buffer.alloc(5);
  bytes[0] = 0x4a;
  bytes.writeInt32LE(value, 1);
  return bytes;
};

export interface JoblibArraySpec {
  readonly module?: string;
  readonly shape?: readonly number[];
  readonly dtype?: string;
  readonly itemsize?: number;
  readonly flags?: number;
  readonly dtypeCallable?: readonly [module: string, name: string];
  readonly alignment?: "omitted" | "none" | "declared";
}

export const joblibArrayWrapper = ({
  module = "joblib.numpy_pickle",
  shape = [3],
  dtype = "i4",
  itemsize = -1,
  flags = 0,
  dtypeCallable = ["numpy", "dtype"],
  alignment = "declared",
}: JoblibArraySpec = {}): Buffer =>
  pickle(
    op.global(module, "NumpyArrayWrapper"),
    op.emptyTuple,
    Buffer.of(0x81),
    op.emptyDict,
    op.mark,
    op.unicode("shape"),
    op.mark,
    ...shape.map(op.int),
    op.tuple,
    op.unicode("dtype"),
    op.global(...dtypeCallable),
    op.unicode(dtype),
    op.newFalse,
    op.newTrue,
    Buffer.of(0x87),
    op.reduce,
    op.mark,
    op.int(3),
    op.unicode("<"),
    op.none,
    op.none,
    op.none,
    int32(itemsize),
    int32(-1),
    op.int(flags),
    op.tuple,
    op.build,
    ...(alignment === "omitted"
      ? []
      : [
          op.unicode("numpy_array_alignment_bytes"),
          alignment === "none" ? op.none : op.int(16),
        ]),
    op.setitems,
    op.build,
  );

export const joblibFile = (...values: Buffer[]): Buffer =>
  pickle(
    op.proto(4),
    op.emptyList,
    op.mark,
    ...values,
    op.int(1),
    op.appends,
    op.stop,
  );

export const JOBLIB_LIST_START = 4;
