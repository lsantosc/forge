import { z } from "zod";

export const adapterId = z.string().regex(/\S/);
