import { sha256Hex } from "../../kernel/sha256Hex.js";

const SVD_TEXT_LIMITATION =
  "Inline svd_xml UTF-8 text is not retained in Evidence and is unavailable from this record; parameters.svd_xml_sha256 records the SHA-256 digest of the caller-supplied svd_xml.";

/** Retain a digest in place of caller-supplied inline SVD text. */
export const firmwareSvdEvidenceFields = <
  Input extends { readonly svd_xml?: string | undefined },
>(
  { svd_xml, ...parameters }: Input,
  limitations: readonly string[],
) => {
  if (svd_xml === undefined) return { parameters, limitations };
  return {
    parameters: { ...parameters, svd_xml_sha256: sha256Hex(svd_xml) },
    limitations: [...limitations, SVD_TEXT_LIMITATION],
  };
};
