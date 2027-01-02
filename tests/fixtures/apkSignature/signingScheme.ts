import { uint32LE as u32 } from "../../../src/native/BinaryInteger.fixture.js";

const lp = (bytes: Uint8Array): Buffer =>
  Buffer.concat([u32(bytes.length), bytes]);

export const apkSchemeValue = (
  signedData: Uint8Array,
  sdkRange?: { readonly min: number; readonly max: number },
  signatureAlgorithmId = 0x0103,
): Uint8Array =>
  lp(apkSchemeSigner(signedData, sdkRange, signatureAlgorithmId));

export const apkSchemeSigner = (
  signedData: Uint8Array,
  sdkRange?: { readonly min: number; readonly max: number },
  signatureAlgorithmId = 0x0103,
): Uint8Array => {
  const signature = Buffer.concat([
    u32(signatureAlgorithmId),
    lp(Uint8Array.of(1)),
  ]);
  const signer = Buffer.concat([
    lp(signedData),
    ...(sdkRange === undefined ? [] : [u32(sdkRange.min), u32(sdkRange.max)]),
    lp(lp(signature)),
    lp(new Uint8Array()),
  ]);
  return lp(signer);
};
