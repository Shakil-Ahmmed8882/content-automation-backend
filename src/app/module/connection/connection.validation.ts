import { z } from "zod";

const selectPage = z
	.object({
		pageId: z.string().trim().min(1, "pageId is required").optional(),
		pageIds: z.array(z.string().trim().min(1)).min(1).optional(),
	})
	.refine(
		(value) => Boolean(value.pageId || value.pageIds?.length),
		"pageId or pageIds is required",
	);

const setDefault = z.object({ isDefault: z.literal(true) });

export const ConnectionValidation = {
	selectPage,
	setDefault,
};
