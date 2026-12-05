/**
 * These immutable projection facts also identify exact historical summaries.
 * Preserve their shipped wording: changing it requires another explicit
 * historical projection variant rather than rewriting retained Evidence.
 */
export const ARTIFACT_INVENTORY_VIEW_CAVEATS = Object.freeze({
  /** Added for ordinary root formats by ce1f4b1bb. */
  unknownTraversal:
    "Producer traversal coverage is unknown; missing matches do not prove source absence.",
  /** Added for ordinary root formats by b395190e4. */
  unknownContentHashes:
    "Content hashes are unknown for some recorded files; missing node IDs do not prove content absence.",
  /** Added for Nuitka inventory views. */
  nuitkaModuleListingUnknown:
    "The Nuitka module listing is unknown; missing module rows do not prove module absence.",
  nuitkaProtectionRestrictsContent:
    "Nuitka constant content is withheld because the protection status is not confirmed open-source.",
  nuitkaPartialDecode:
    "Some Nuitka constants are only partially decoded or undecoded; missing values do not prove absence.",
});
