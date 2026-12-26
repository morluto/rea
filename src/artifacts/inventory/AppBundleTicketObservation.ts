import type { ArtifactNode } from "../../domain/artifactGraph.js";
import { anatomyNameIs } from "../../domain/apple/appleBundleAnatomy.js";
import {
  hasStapledTicketMagic,
  unknownStapledTicket,
  unrecognizedStapledTicket,
} from "../../domain/apple/stapledTicket.js";
import type { MacosAppMetadata } from "../../domain/formatMetadata/stapledTicketMetadata.js";
import type { ArtifactEntry } from "../../resources/index.js";

const CONTENTS_PATH = "Contents";
const TICKET_PATH = "Contents/CodeResources";

interface MemberContent {
  readonly node: Pick<ArtifactNode, "sha256" | "size">;
  readonly prefix: Uint8Array;
}

export class AppBundleTicketObservation {
  #macosLayout = false;
  #ticket: MacosAppMetadata["stapled_ticket"] | undefined;

  observe(
    { path, kind }: Pick<ArtifactEntry, "path" | "kind">,
    content: MemberContent | undefined,
  ): void {
    if (anatomyNameIs(path, CONTENTS_PATH)) {
      this.#macosLayout ||= kind === "directory" || kind === "symlink";
      if (kind === "symlink")
        this.incomplete(`${path} is a symlink, which REA does not follow.`);
    } else if (anatomyNameIs(path, TICKET_PATH)) {
      if (kind !== "file")
        this.incomplete(`${path} is a ${kind}, not a regular file.`);
      else if (content === undefined) this.omit(path);
      else
        this.#ticket ??= hasStapledTicketMagic(content.prefix)
          ? {
              status: "stapled",
              path,
              length: content.node.size,
              sha256: content.node.sha256,
            }
          : unrecognizedStapledTicket(path);
    }
  }

  omit(path: string): void {
    if (anatomyNameIs(path, CONTENTS_PATH) || anatomyNameIs(path, TICKET_PATH))
      this.incomplete(`${path} was not read.`);
  }

  incomplete(reason: string): void {
    this.#ticket ??= unknownStapledTicket(reason);
  }

  metadata(): MacosAppMetadata | undefined {
    return this.#macosLayout
      ? {
          kind: "macos-app",
          stapled_ticket: this.#ticket ?? { status: "not-stapled" },
        }
      : undefined;
  }
}
