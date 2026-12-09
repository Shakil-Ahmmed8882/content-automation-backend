import { z } from "zod";

const publishTarget = z.object({
	platformKey: z.string().trim().min(1),
	connectionId: z.string().uuid().optional(),
});

const startPublish = z
	.object({
		targets: z.array(publishTarget).min(1).optional(),
		platforms: z.array(z.string().trim().min(1)).min(1).optional(),
		platformKeys: z.array(z.string().trim().min(1)).min(1).optional(),
	})
	.refine(
		(value) =>
			Boolean(value.targets?.length || value.platforms?.length || value.platformKeys?.length),
		{
			message: "Select at least one target to publish to",
		},
	);

export const ExecutionValidation = {
	startPublish,
};
