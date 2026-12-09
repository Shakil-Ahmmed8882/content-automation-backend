import { z } from "zod";

const signedRequest = z.object({ signed_request: z.string().min(1).max(20_000) });
const deletionCode = z.object({ code: z.string().uuid() });

export const LegalValidation = { signedRequest, deletionCode };
