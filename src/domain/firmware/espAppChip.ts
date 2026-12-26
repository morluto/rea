import { z } from "zod";

export const espAppChipSchema = z.enum(["esp32c3", "esp32c6", "esp32h2"]);
export type EspAppChip = z.output<typeof espAppChipSchema>;
