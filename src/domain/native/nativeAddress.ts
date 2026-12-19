import { z } from "zod";

export const OBSERVED_NATIVE_ADDRESS_PATTERN =
  /^(?:(?:[A-Za-z0-9._~\x2d]|%[0-9A-F]{2})+:)?0x[0-9a-f]+$/u;

export const nativeAddressObservationSchema = z
  .string()
  .regex(OBSERVED_NATIVE_ADDRESS_PATTERN);

export const nativeAddressSchema = z
  .string()
  .regex(
    /^(?:(?:[A-Za-z0-9._~\x2d]|%[0-9A-F]{2})+:)?0x(?:0|[1-9a-f][0-9a-f]*)$/u,
  );

export const nativeAddressCoordinateInputSchema = z
  .string()
  .regex(/^(?:(?:[A-Za-z0-9._~\x2d]|%[0-9a-fA-F]{2})+:)?0[xX][0-9a-fA-F]+$/u)
  .transform((address) => {
    const separator = address.lastIndexOf(":") + 1;
    const space =
      separator === 0
        ? null
        : address
            .slice(0, separator - 1)
            .replace(/%[0-9a-fA-F]{2}/gu, (escape) => escape.toUpperCase());
    return {
      space,
      offset: BigInt(address.slice(separator)),
    };
  });

export const nativeAddressInputSchema =
  nativeAddressCoordinateInputSchema.transform(
    ({ space, offset }) =>
      `${space === null ? "" : `${space}:`}0x${offset.toString(16)}`,
  );
