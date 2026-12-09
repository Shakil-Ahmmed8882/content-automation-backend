import { prisma } from "../../src/app/lib/prisma";

/** Deletes exactly the given users (by email) — never a wildcard/pattern
 * delete, so a test run can never touch rows it didn't create. `accounts`
 * cascades via the FK (see prisma/schema/account.prisma). */
export const deleteUsersByEmail = async (emails: string[]) => {
	if (!emails.length) {
		return;
	}
	await prisma.user.deleteMany({ where: { email: { in: emails } } });
};

/** Deletes exactly the given platforms (by key) — never a wildcard delete,
 * so a test run never touches the seeded `linkedin`/`facebook` rows. */
export const deletePlatformsByKey = async (keys: string[]) => {
	if (!keys.length) {
		return;
	}
	const platforms = await prisma.platform.findMany({
		where: { key: { in: keys } },
		select: { id: true },
	});
	const platformIds = platforms.map(({ id }) => id);
	if (platformIds.length) {
		// Platform rows are referenced by test publications and connections. Remove
		// only rows under the throwaway keys before deleting those platforms.
		await prisma.publication.deleteMany({ where: { platformId: { in: platformIds } } });
		await prisma.socialConnection.deleteMany({ where: { platformId: { in: platformIds } } });
	}
	await prisma.platform.deleteMany({ where: { key: { in: keys } } });
};
