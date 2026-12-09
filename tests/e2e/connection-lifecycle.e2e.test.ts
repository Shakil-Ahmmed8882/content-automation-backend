import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/app/lib/prisma";
import { runConnectionLifecycle } from "../../src/app/lib/cron";
import { ConnectionService } from "../../src/app/module/connection/connection.service";
import { registerConnector } from "../../src/app/module/connection/connectors";
import type { ISocialConnector } from "../../src/app/module/connection/connection.interface";
import { ConnectionStatus, PlatformStatus } from "../../src/generated/prisma/enums";
import { createVerifiedUser } from "../helpers/authUser";
import { deletePlatformsByKey, deleteUsersByEmail } from "../helpers/db";

const runId = randomUUID();
const email = `e2e-lifecycle-${runId}@example.com`;
const platformKey = `e2e-lifecycle-${runId}`;
const connectionIds: string[] = [];
let platformId = "";
let userId = "";
const restoreConnector = registerConnector({
	key: platformKey,
	requiredScopes: [],
	buildAuthUrl: () => "https://provider.invalid/oauth",
	handleCallback: async () => {
		throw new Error("The lifecycle test never exchanges provider credentials");
	},
	verify: async () => ({ ok: true, scopes: [] }),
} satisfies ISocialConnector);

afterAll(async () => {
	restoreConnector();
	await deletePlatformsByKey([platformKey]);
	await deleteUsersByEmail([email]);
});

describe("social connection lifecycle cron", () => {
	it("marks expiring and expired connections and attempts each reconnect email once", async () => {
		await createVerifiedUser(email);
		const user = await prisma.user.findUniqueOrThrow({ where: { email } });
		userId = user.id;
		const platform = await prisma.platform.create({
			data: { key: platformKey, name: "Lifecycle test", status: PlatformStatus.LIVE },
		});
		platformId = platform.id;

		const now = new Date();
		const expiring = await ConnectionService.storeConnection(userId, platformId, {
			platformAccountId: `expiring-${runId}`,
			platformAccountName: "Expiring",
			accessToken: "expiring-token",
			expiresAt: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000),
		});
		const expired = await ConnectionService.storeConnection(userId, platformId, {
			platformAccountId: `expired-${runId}`,
			platformAccountName: "Expired",
			accessToken: "expired-token",
			expiresAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
		});
		connectionIds.push(expiring.id, expired.id);
		await prisma.socialConnection.updateMany({
			where: { id: { in: connectionIds } },
			data: { lastCheckedAt: new Date(now.getTime() - 48 * 60 * 60 * 1000) },
		});
		const sendReconnectEmail = vi.fn(async () => undefined);
		const dependencies = { now: () => now, sendReconnectEmail, connectionIds };

		await runConnectionLifecycle(dependencies);
		const firstRun = await prisma.socialConnection.findMany({
			where: { id: { in: connectionIds } },
			orderBy: { platformAccountName: "asc" },
		});
		expect(firstRun.find((row) => row.id === expiring.id)?.status).toBe(ConnectionStatus.EXPIRING);
		expect(firstRun.find((row) => row.id === expired.id)?.status).toBe(ConnectionStatus.EXPIRED);
		expect(sendReconnectEmail).toHaveBeenCalledTimes(2);

		await runConnectionLifecycle(dependencies);
		expect(sendReconnectEmail).toHaveBeenCalledTimes(2);
	});
});
