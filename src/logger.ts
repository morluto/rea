import pino, { type Logger } from "pino";
import type { LogLevel } from "./config/processStart.js";

export const createLogger = (mode: "mcp" | "cli", level: LogLevel): Logger =>
  pino(
    {
      level,
      base: { application: "rea", mode },
    },
    pino.destination({ dest: 2, sync: false }),
  );

export const silentLogger = pino({ level: "silent" });
