import { createHash } from "node:crypto";
import { createFileRegistry, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { expect, it } from "vitest";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { buildNativePeFixture } from "../ManagedPe.fixture.js";
import {
  assembly,
  assemblyWithDescriptors,
  descriptor,
  namedDescriptor,
  splitBase64,
} from "../../../tests/fixtures/protobufAssembly.js";
import { recoverProtobufDescriptors } from "./ManagedProtobufDescriptors.js";

const recover = (bytes: Buffer, maxDescriptorBytes = 1 << 20) =>
  recoverProtobufDescriptors(
    bytes,
    { path: "/x/Demo.dll", sha256: "0".repeat(64), bytes: bytes.length },
    {
      max_descriptor_bytes: maxDescriptorBytes,
      max_descriptor_depth: 100,
      max_metadata_representation_bytes: undefined,
    },
  );

it("recovers a descriptor from a static constructor's literals byte for byte", () => {
  const bytes = descriptor();
  const result = recover(assembly(splitBase64(bytes)));
  expect(result.coverage).toEqual({
    status: "complete",
    static_constructors: 1,
    decode_sites: 1,
  });
  expect(result.limitations).toEqual([]);
  expect(result.descriptors).toEqual([
    {
      type: "Demo.GreeterReflection",
      method_token: "0x06000001",
      source: "assembly",
      file: "greeter.proto",
      package: "demo",
      syntax: "proto3",
      dependencies: [],
      message_types: ["HelloRequest", "HelloReply"],
      enum_types: [],
      services: [
        {
          name: "Greeter",
          methods: [
            {
              name: "SayHello",
              input_type: ".demo.HelloRequest",
              output_type: ".demo.HelloReply",
              client_streaming: false,
              server_streaming: true,
            },
          ],
        },
      ],
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  ]);
  // The set holds the original bytes and builds a registry.
  const set = fromBinary(
    FileDescriptorSetSchema,
    Buffer.from(result.descriptor_set!.base64, "base64"),
  );
  expect(toBinary(FileDescriptorProtoSchema, set.file[0]!)).toEqual(bytes);
  expect(createFileRegistry(set).getMessage("demo.HelloReply")).toBeDefined();
});

it("adds well-known imports and names imports it cannot supply", () => {
  const result = recover(
    assembly(
      splitBase64(
        descriptor(["google/protobuf/timestamp.proto", "vendor/extra.proto"]),
      ),
    ),
  );
  expect(result.descriptors.map(({ file, source }) => [file, source])).toEqual([
    ["google/protobuf/timestamp.proto", "well-known"],
    ["greeter.proto", "assembly"],
  ]);
  expect(result.missing_dependencies).toEqual(["vendor/extra.proto"]);
  expect(result.coverage.status).toBe("partial");
});

it.each([
  [false, false],
  [true, false],
  [true, true],
] as const)(
  "retains the first same-name descriptor with conflict %s and reverse order %s",
  (conflict, reverse) => {
    const first = namedDescriptor("shared.proto", "First");
    const second = conflict
      ? namedDescriptor("shared.proto", "Other")
      : Buffer.from(first);
    expect(second.length).toBe(first.length);
    const inputs = reverse ? [second, first] : [first, second];
    const independent = namedDescriptor("independent.proto", "Independent");
    const result = recover(assemblyWithDescriptors([...inputs, independent]));
    expect(result.coverage).toEqual({
      status: conflict ? "partial" : "complete",
      static_constructors: 1,
      decode_sites: 3,
    });
    expect(result.descriptors.map(({ file }) => file)).toEqual([
      "shared.proto",
      "independent.proto",
    ]);
    expect(result.descriptors[0]).toMatchObject({
      message_types: [reverse ? "Other" : "First"],
      sha256: createHash("sha256").update(inputs[0]!).digest("hex"),
    });
    const set = fromBinary(
      FileDescriptorSetSchema,
      Buffer.from(result.descriptor_set!.base64, "base64"),
    );
    for (const [index, bytes] of [inputs[0]!, independent].entries())
      expect(
        Buffer.from(
          toBinary(FileDescriptorProtoSchema, set.file[index]!),
        ).equals(bytes),
      ).toBe(true);
    expect(result.rejected).toEqual([]);
    expect(result.missing_dependencies).toEqual([]);
    expect(result.limitations).toEqual([
      "1 descriptor(s) repeat an earlier file name; only the first is listed.",
      ...(conflict
        ? [
            "1 descriptor(s) repeat an earlier file name with different bytes; only the first is listed.",
          ]
        : []),
    ]);
  },
);

it("counts conflicting copies separately from identical repeated descriptors", () => {
  const first = namedDescriptor("shared.proto", "First");
  const other = namedDescriptor("shared.proto", "Other");
  const result = recover(
    assemblyWithDescriptors([first, other, other, Buffer.from(first)]),
  );
  expect(result.coverage).toMatchObject({ status: "partial", decode_sites: 4 });
  expect(result.descriptors).toHaveLength(1);
  expect(result.descriptors[0]?.message_types).toEqual(["First"]);
  expect(result.limitations).toEqual([
    "3 descriptor(s) repeat an earlier file name; only the first is listed.",
    "2 descriptor(s) repeat an earlier file name with different bytes; only the first is listed.",
  ]);
});

it("preserves case-sensitive descriptor file names", () => {
  const result = recover(
    assemblyWithDescriptors([
      namedDescriptor("shared.proto", "First"),
      namedDescriptor("Shared.proto", "Other"),
    ]),
  );
  expect(result.coverage).toMatchObject({
    status: "complete",
    decode_sites: 2,
  });
  expect(result.descriptors.map(({ file }) => file)).toEqual([
    "shared.proto",
    "Shared.proto",
  ]);
  expect(result.limitations).toEqual([]);
});

it("lists decode sites that are not descriptors as rejected", () => {
  const notDescriptor = recover(assembly(["aGVsbG8gd29ybGQ="]));
  expect(notDescriptor.descriptors).toEqual([]);
  expect(notDescriptor.rejected).toEqual([
    {
      type: "Demo.GreeterReflection",
      method_token: "0x06000001",
      reason: "the decoded bytes are not a FileDescriptorProto",
    },
  ]);
  const notBase64 = recover(assembly(["not base64!"]));
  expect(notBase64.rejected[0]?.reason).toBe(
    "the concatenated literals are not base64",
  );
  // Literals passed to another method are not a decode site.
  const otherCall = recover(
    assembly(splitBase64(descriptor()), { decodeName: "ToString" }),
  );
  expect(otherCall.coverage.decode_sites).toBe(0);
  expect(otherCall.limitations[0]).toMatch(/^No static constructor/u);
});

it("bounds repeated literals before joining them", () => {
  const thrown = (() => {
    try {
      recover(assembly(["QUFBQUFBQUFBQUFB"], { loads: Array(10).fill(0) }), 16);
    } catch (cause) {
      return cause;
    }
    return undefined;
  })();
  expect(thrown).toBeInstanceOf(ParseFailureError);
  expect((thrown as ParseFailureError).failure).toMatchObject({
    kind: "limit",
    limit: { name: "max_descriptor_bytes", maximum: 16 },
  });
});

it("refuses a file without a CLI header", () => {
  expect(() => recover(buildNativePeFixture())).toThrow(ParseFailureError);
});

it("recovers descriptors joined through either String.Concat form", () => {
  const bytes = descriptor();
  const base64 = Buffer.from(bytes).toString("base64");
  const third = Math.ceil(base64.length / 3);
  const overload = [0, 1, 2].map((part) =>
    base64.slice(part * third, (part + 1) * third),
  );
  for (const literals of [overload, splitBase64(bytes)]) {
    const result = recover(assembly(literals));
    expect(result.descriptors[0]?.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  }
  expect(splitBase64(bytes).length).toBeGreaterThan(4);
});

it("charges a descriptor's nested messages before decoding it", () => {
  // name, then 20,000 empty DescriptorProto entries (field 4).
  const name = Buffer.from("many.proto");
  const bytes = Buffer.concat([
    Buffer.of(0x0a, name.length),
    name,
    Buffer.alloc(40_000, 0).map((_, index) => (index % 2 === 0 ? 0x22 : 0)),
  ]);
  const thrown = (() => {
    try {
      recoverProtobufDescriptors(
        assembly(
          Buffer.from(bytes)
            .toString("base64")
            .match(/.{1,4000}/gu) ?? [],
        ),
        { path: "/x/Demo.dll", sha256: "0".repeat(64), bytes: 0 },
        {
          max_descriptor_bytes: 1 << 20,
          max_descriptor_depth: 100,
          max_metadata_representation_bytes: 2_000_000,
        },
      );
    } catch (cause) {
      return cause;
    }
    return undefined;
  })();
  // The default budget admits the same descriptor.
  expect(
    recover(
      assembly(
        Buffer.from(bytes)
          .toString("base64")
          .match(/.{1,4000}/gu) ?? [],
      ),
    ).descriptors[0]?.message_types,
  ).toHaveLength(20_000);
  expect((thrown as ParseFailureError | undefined)?.failure).toMatchObject({
    kind: "limit",
    limit: { name: "max_metadata_representation_bytes" },
  });
});

it("refuses a descriptor nested deeper than max_descriptor_depth by name", () => {
  // message_type (field 4), then nested_type (field 3) ten levels deep.
  const nested = (depth: number): Buffer =>
    depth === 0
      ? Buffer.alloc(0)
      : (() => {
          const inner = nested(depth - 1);
          return Buffer.concat([Buffer.of(0x1a, inner.length), inner]);
        })();
  const message = nested(10);
  const name = Buffer.from("deep.proto");
  const bytes = Buffer.concat([
    Buffer.of(0x0a, name.length),
    name,
    Buffer.of(0x22, message.length),
    message,
  ]);
  const literals = splitBase64(bytes);
  expect(recover(assembly(literals)).descriptors[0]?.file).toBe("deep.proto");
  const thrown = (() => {
    try {
      recoverProtobufDescriptors(
        assembly(literals),
        { path: "/x/Demo.dll", sha256: "0".repeat(64), bytes: 0 },
        {
          max_descriptor_bytes: 1 << 20,
          max_descriptor_depth: 5,
          max_metadata_representation_bytes: undefined,
        },
      );
    } catch (cause) {
      return cause;
    }
    return undefined;
  })();
  expect((thrown as ParseFailureError | undefined)?.failure).toMatchObject({
    kind: "limit",
    limit: { name: "max_descriptor_depth", maximum: 5 },
  });
});
