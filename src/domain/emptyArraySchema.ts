import { z } from "zod";

export const emptyArraySchema = z.array(z.never()).length(0);
