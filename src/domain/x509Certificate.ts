import { X509Certificate } from "node:crypto";

import { z } from "zod";

import { sha256Hex } from "../kernel/sha256Hex.js";
import { digestSchema } from "./digests.js";

export const x509CertificateFactsSchema = z.strictObject({
  sha256_fingerprint: digestSchema,
  subject: z.string().nullable(),
  issuer: z.string().nullable(),
  serial_number: z.string().nullable(),
  not_before: z.string().nullable(),
  not_after: z.string().nullable(),
  public_key_algorithm: z.string().nullable(),
});
export type X509CertificateFacts = z.infer<typeof x509CertificateFactsSchema>;

const attempt = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

export const certificateFacts = (der: Uint8Array): X509CertificateFacts => {
  const cert = attempt(() => {
    const pem = `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString("base64")}\n-----END CERTIFICATE-----\n`;
    const parsed = new X509Certificate(pem);
    return parsed.raw.equals(Buffer.from(der)) ? parsed : null;
  });
  return {
    sha256_fingerprint: sha256Hex(der),
    subject: cert?.subject ?? null,
    issuer: cert?.issuer ?? null,
    serial_number: cert?.serialNumber ?? null,
    not_before: cert ? attempt(() => cert.validFromDate.toISOString()) : null,
    not_after: cert ? attempt(() => cert.validToDate.toISOString()) : null,
    public_key_algorithm: cert
      ? attempt(() => cert.publicKey.asymmetricKeyType ?? null)
      : null,
  };
};
