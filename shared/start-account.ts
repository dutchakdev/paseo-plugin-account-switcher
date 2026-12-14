import { z } from "zod";
import { ProviderSchema } from "./contracts";

export const START_ACCOUNT = "account-switcher.start";
export const StartAccount = z.object({
  hostId: z.string().min(1),
  provider: ProviderSchema,
  id: z.string().trim().min(1),
});
