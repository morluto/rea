import type { X509CertificateFacts } from "../domain/x509Certificate.js";

export type Certificate = X509CertificateFacts | null;

/**
 * Serialized bytes per DER byte of a distinguished name. RFC 2253 escapes a
 * byte as `\XX` or `\"`, which JSON-escapes to 4 bytes (measured with the
 * platform parser); the serial's hex is 2 bytes per DER byte, and the
 * subject, issuer and serial are disjoint parts of the DER.
 */
const DN_EXPANSION = 4;

export const certificateBytes = (der: Uint8Array | undefined): number =>
  256 + DN_EXPANSION * (der?.length ?? 0);

export const certificateSummaryBytes = (der: Uint8Array): number =>
  128 + DN_EXPANSION * der.length;

export const jsonStringBytes = (text: string): number => 2 + 6 * text.length;
