export const ARTIFACT_INVENTORY_VIEW_CAVEATS = Object.freeze({
  unknownTraversal:
    "Producer traversal coverage is unknown; missing matches do not prove source absence.",
  unknownContentHashes:
    "Content hashes are unknown for some recorded files; missing node IDs do not prove content absence.",
  nuitkaModuleListingUnknown:
    "The Nuitka module listing is unknown; missing module rows do not prove module absence.",
  nuitkaProtectionRestrictsContent:
    "Nuitka constant content is withheld because the protection status is not confirmed open-source.",
  nuitkaPartialDecode:
    "Some Nuitka constants are only partially decoded or undecoded; missing values do not prove absence.",
});
