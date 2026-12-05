import { createHash } from "node:crypto";
import {
  create,
  createFileRegistry,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { expect, it } from "vitest";
import { ParseFailureError } from "../../domain/parseFailure.js";
import {
  buildManagedPeFixture,
  buildNativePeFixture,
  fixtureUserStringHeap,
} from "../ManagedPe.fixture.js";
import { recoverProtobufDescriptors } from "./ManagedProtobufDescriptors.js";

const descriptor = (dependencies: string[] = []) =>
  toBinary(
    FileDescriptorProtoSchema,
    create(FileDescriptorProtoSchema, {
      name: "greeter.proto",
      package: "demo",
      syntax: "proto3",
      dependency: dependencies,
      messageType: [{ name: "HelloRequest" }, { name: "HelloReply" }],
      service: [
        {
          name: "Greeter",
          method: [
            {
              name: "SayHello",
              inputType: ".demo.HelloRequest",
              outputType: ".demo.HelloReply",
              serverStreaming: true,
            },
          ],
        },
      ],
    }),
  );

/** `ldstr` each literal in order, `call` member ref 1, `pop`, `ret`, in a tiny body. */
const staticConstructor = (literalTokens: readonly string[]) => {
  const il = Buffer.concat([
    ...literalTokens.map((token) => {
      const instruction = Buffer.alloc(5);
      instruction[0] = 0x72;
      instruction.writeUInt32LE(Number.parseInt(token, 16), 1);
      return instruction;
    }),
    Buffer.of(0x28, 0x01, 0x00, 0x00, 0x0a, 0x26, 0x2a),
  ]);
  if (il.length >= 64) throw new Error("Fixture IL needs a fat header");
  return Buffer.concat([Buffer.of((il.length << 2) | 0x02), il]);
};

/**
 * A managed assembly whose `Demo.GreeterReflection..cctor` passes `literals`
 * to System.Convert.FromBase64String, as protoc's C# output does.
 */
const assembly = (
  literals: readonly string[],
  options: {
    readonly loads?: readonly number[];
    readonly memberName?: string;
  } = {},
) => {
  const { heap, tokens } = fixtureUserStringHeap(literals);
  return buildManagedPeFixture({
    typeNamespace: "Demo",
    typeName: "GreeterReflection",
    methodName: ".cctor",
    ilBody: staticConstructor(
      (options.loads ?? literals.map((_, index) => index)).map(
        (index) => tokens[index]!,
      ),
    ),
    userStringHeap: heap,
    typeReferences: [{ namespace: "System", name: "Convert" }],
    // MemberRefParent: TypeRef (tag 1) row 2, after TargetFrameworkAttribute.
    memberRefParentRaw: (2 << 3) | 1,
    memberRefName: options.memberName ?? "FromBase64String",
  });
};

const recover = (bytes: Buffer, maxDescriptorBytes = 1 << 20) =>
  recoverProtobufDescriptors(
    bytes,
    { path: "/x/Demo.dll", sha256: "0".repeat(64), bytes: bytes.length },
    {
      max_descriptor_bytes: maxDescriptorBytes,
      max_metadata_representation_bytes: undefined,
    },
  );

const splitBase64 = (bytes: Uint8Array) =>
  Buffer.from(bytes)
    .toString("base64")
    .match(/.{1,24}/gu) ?? [];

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
    assembly(splitBase64(descriptor()), { memberName: "Concat" }),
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
