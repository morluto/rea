import { expect, it } from "vitest";

import { MCUBOOT_MAGIC } from "../firmware/mcuboot.js";
import { mcubootMetadataSchema } from "../formatMetadata/firmwareMetadata.js";
import {
  mcubootSummaryMetadataSchema,
  summarizeMcuboot,
} from "./mcubootSummary.js";

const ENCRYPTION_TLV_NAMES = [
  "enc-rsa2048",
  "enc-kw",
  "enc-ec256",
  "enc-x25519",
  "enc-x25519-sha512",
];

it("keeps all five MCUboot encryption TLV types in the summary", () => {
  const metadata = mcubootMetadataSchema.parse({
    kind: "mcuboot",
    magic: MCUBOOT_MAGIC,
    load_address: 0,
    header_size: 32,
    protected_tlv_size: 0,
    image_size: 0,
    flags: 0,
    flag_names: [],
    unknown_flags: 0,
    version: { major: 1, minor: 0, revision: 0, build_num: 0, text: "1.0.0+0" },
    pad1: 0,
    encrypted: true,
    compressed: false,
    encryption_tlvs: [...ENCRYPTION_TLV_NAMES, "enc-kw"],
    security_counter: null,
    unprotected_tlv_size: null,
    trailing_bytes: 0,
    trailing_erased_only: false,
    digests: [],
    signatures: [],
    dependencies: [],
    tlv_records: [],
    omitted_tlv_records: 0,
  });

  const summary = mcubootSummaryMetadataSchema.parse(
    summarizeMcuboot(metadata),
  );

  expect(summary.encryption_tlv_types).toEqual(ENCRYPTION_TLV_NAMES);
});
