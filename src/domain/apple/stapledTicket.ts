import { matchesMagic } from "../binaryContainer.js";
import type {
  MacosAppMetadata,
  MacosDmgMetadata,
} from "../formatMetadata/stapledTicketMetadata.js";

const TICKET_MAGIC = Buffer.from("s8ch", "latin1");

export const hasStapledTicketMagic = (bytes: Uint8Array): boolean =>
  matchesMagic(bytes, TICKET_MAGIC);

export const unknownStapledTicket = (reason: string) =>
  ({ status: "unknown", reason }) as const;

export const unrecognizedStapledTicket = (location: string) =>
  unknownStapledTicket(
    `${location} does not start with s8ch, the only ticket prefix REA recognizes.`,
  );

export const STAPLED_TICKET_LIMITATION =
  "Stapled notarization ticket cryptographic validity and revocation are not checked against Apple online services.";

export const absentStapleLimitation = (subject: string): string =>
  `No stapled notarization ticket was found; an absent staple does not prove the ${subject} was not notarized.`;

export const rootStapledTicketLimitation = ({
  kind,
  stapled_ticket: ticket,
}: MacosAppMetadata | MacosDmgMetadata): string =>
  ticket.status === "stapled"
    ? STAPLED_TICKET_LIMITATION
    : ticket.status === "unknown"
      ? `Stapled notarization ticket state is unknown: ${ticket.reason}`
      : absentStapleLimitation(kind === "macos-app" ? "app" : "disk image");
