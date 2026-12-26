import {
  LEAF_CERTIFICATE,
  oid,
  signedDataBlock,
  signerInfo,
  tlv,
} from "./apkSignature/v1SignatureBlock.js";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

export const PROFILE_CERTIFICATE_SHA256 =
  "9224e30fd7981ebeb903d2593075845316d5c4f546c2f3e4675c03ef3302ef88";

export const plist = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${body}</dict></plist>`;

export const cmsMessage = (payload: Uint8Array | string): Buffer =>
  Buffer.from(
    signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      encapsulatedContent: tlv(
        0x04,
        typeof payload === "string" ? text(payload) : payload,
      ),
    }),
  );

export const PROFILE_ENTITLEMENTS = `<dict>
<key>com.apple.application-identifier</key><string>ABCDE12345.com.example.fixture</string>
<key>keychain-access-groups</key><array><string>ABCDE12345.*</string></array>
<key>com.apple.security.get-task-allow</key><true/></dict>`;

export const DEVICE_LIMITED =
  "<key>ProvisionedDevices</key><array><string>00000000-0000000000000000</string></array>";

export const profilePlist = ({
  devices = DEVICE_LIMITED,
  extra = "",
  certificate = Buffer.from(LEAF_CERTIFICATE).toString("base64"),
}: {
  readonly devices?: string;
  readonly extra?: string;
  readonly certificate?: string;
} = {}): string =>
  plist(`<key>Name</key><string>REA Fixture Profile</string>
<key>TeamIdentifier</key><array><string>ABCDE12345</string></array>
<key>ExpirationDate</key><date>2030-01-01T00:00:00Z</date>${devices}
<key>Entitlements</key>${PROFILE_ENTITLEMENTS}
<key>DeveloperCertificates</key><array><data>${certificate}</data></array>${extra}`);

type DerValue =
  | string
  | boolean
  | number
  | Uint8Array
  | Date
  | readonly DerValue[]
  | { readonly raw: Uint8Array };

export const derValue = (value: DerValue): Uint8Array => {
  if (typeof value === "string") return tlv(0x0c, text(value));
  if (typeof value === "boolean")
    return tlv(0x01, Uint8Array.of(value ? 0xff : 0));
  if (typeof value === "number") return tlv(0x02, Uint8Array.of(value));
  if (value instanceof Uint8Array) return tlv(0x04, value);
  if (value instanceof Date)
    return tlv(
      0x17,
      text(`${value.toISOString().slice(2, 19).replace(/[-:T]/gu, "")}Z`),
    );
  if ("raw" in value) return value.raw;
  return tlv(0x30, ...value.map(derValue));
};

const derPairs = (
  entries: Readonly<Record<string, DerValue>>,
): readonly Uint8Array[] =>
  Object.entries(entries).map(([key, value]) =>
    tlv(0x30, derValue(key), derValue(value)),
  );

export const derDictionary = (
  entries: Readonly<Record<string, DerValue>>,
): Uint8Array => tlv(0x31, ...derPairs(entries));

export const derEntitlements = (
  entries: Readonly<Record<string, DerValue>>,
  version = 1,
): Uint8Array => tlv(0x70, derValue(version), tlv(0xb0, ...derPairs(entries)));

export const derProfilePayload = (
  overrides: Readonly<Record<string, DerValue>> = {},
): Uint8Array =>
  derDictionary({
    Name: "REA Fixture Profile",
    TeamIdentifier: ["ABCDE12345"],
    ExpirationDate: new Date("2030-01-01T00:00:00Z"),
    ProvisionedDevices: ["00000000-0000000000000000"],
    DeveloperCertificates: [Buffer.from(PROFILE_CERTIFICATE_SHA256, "hex")],
    Entitlements: {
      raw: derEntitlements({
        "com.apple.application-identifier": "ABCDE12345.com.example.fixture",
        "com.apple.security.get-task-allow": true,
        "keychain-access-groups": ["ABCDE12345.*"],
      }),
    },
    ...overrides,
  });

export const profileWithDer = (payload: Uint8Array): Buffer =>
  cmsMessage(
    profilePlist({
      extra: `<key>DER-Encoded-Profile</key><data>${cmsMessage(payload).toString("base64")}</data>`,
    }),
  );

export const APP_ENTITLEMENTS = plist(`
<key>com.apple.application-identifier</key><string>ABCDE12345.com.example.fixture</string>
<key>keychain-access-groups</key><array><string>ABCDE12345.shared</string></array>
<key>com.apple.developer.associated-domains</key><array><string>applinks:example.com</string></array>`);

const blob = (magic: number, payload: Uint8Array | string): Buffer => {
  const body = Buffer.from(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(magic, 0);
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
};

export interface SignedMachoOptions {
  readonly xml?: Uint8Array | string;
  readonly der?: Uint8Array;
  readonly signed?: boolean;
  readonly cpuType?: number;
  readonly signatureMagic?: number;
  readonly declaredSignatureBytes?: number;
}

const HEADER_BYTES = 32;
const SIGNATURE_OFFSET = 0x100;

export const signedMacho = ({
  xml,
  der,
  signed = true,
  cpuType = 0x0100000c,
  signatureMagic = 0xfade0cc0,
  declaredSignatureBytes,
}: SignedMachoOptions = {}): Buffer => {
  const blobs = [
    ...(xml === undefined ? [] : [{ slot: 5, bytes: blob(0xfade7171, xml) }]),
    ...(der === undefined ? [] : [{ slot: 7, bytes: blob(0xfade7172, der) }]),
  ];
  const index = Buffer.alloc(12 + blobs.length * 8);
  let at = index.length;
  for (const [position, { slot, bytes }] of blobs.entries()) {
    index.writeUInt32BE(slot, 12 + position * 8);
    index.writeUInt32BE(at, 16 + position * 8);
    at += bytes.length;
  }
  index.writeUInt32BE(signatureMagic, 0);
  index.writeUInt32BE(at, 4);
  index.writeUInt32BE(blobs.length, 8);
  const signature = Buffer.concat([index, ...blobs.map(({ bytes }) => bytes)]);

  const image = Buffer.alloc(SIGNATURE_OFFSET);
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(cpuType, 4);
  image.writeUInt32LE(2, 12);
  if (!signed) return image;
  image.writeUInt32LE(1, 16);
  image.writeUInt32LE(16, 20);
  image.writeUInt32LE(0x1d, HEADER_BYTES);
  image.writeUInt32LE(16, HEADER_BYTES + 4);
  image.writeUInt32LE(SIGNATURE_OFFSET, HEADER_BYTES + 8);
  image.writeUInt32LE(
    declaredSignatureBytes ?? signature.length,
    HEADER_BYTES + 12,
  );
  return Buffer.concat([image, signature]);
};

export const INFO_PLIST = plist(
  "<key>CFBundleIdentifier</key><string>com.example.fixture</string><key>CFBundleExecutable</key><string>Fixture</string><key>CFBundlePackageType</key><string>APPL</string>",
);

export const detachedCmsMessage = (): Buffer =>
  Buffer.from(
    signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
    }),
  );

export const unsupportedCmsType = (): Buffer =>
  Buffer.from(tlv(0x30, oid("1.2.840.113549.1.7.1")));
