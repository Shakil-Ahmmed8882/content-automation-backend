import cron from "node-cron";
import { randomUUID } from "node:crypto";
import { ConnectionStatus } from "../../generated/prisma/enums";
import config from "../config";
import { decrypt } from "./crypto";
import { renderEmailTemplate } from "./emailTemplate";
import { nodemailerSend } from "./nodemailer";
import { prisma } from "./prisma";
import { redisClient } from "./redis";
import { writeAuditLog } from "../utils/audit";
import { getConnector } from "../module/connection/connectors";

const LOCK_KEY = "social-connection-lifecycle:daily";
const LOCK_TTL_SECONDS = 60 * 60;
const VERIFY_AFTER_MS = 24 * 60 * 60 * 1000;
const EXPIRING_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

type LifecycleDependencies = {
	now?: () => Date;
	sendReconnectEmail?: (input: { to: string; name: string; platformName: string }) => Promise<void>;
	connectionIds?: string[];
};

const defaultSendReconnectEmail: NonNullable<LifecycleDependencies["sendReconnectEmail"]> = async ({
	to,
	name,
	platformName,
}) => {
	const html = await renderEmailTemplate("reconnect-needed", {
		name,
		platformName,
		connectionsUrl: `${config.frontend_urls[0]}/connections`,
	});
	await nodemailerSend({ to, subject: `${platformName} needs to be reconnected`, html });
};

const statusForExpiry = (expiresAt: Date | null, fallback: ConnectionStatus, now: Date) => {
	if (!expiresAt) {
		return fallback;
	}
	const remaining = expiresAt.getTime() - now.getTime();
	if (remaining <= 0) {
		return ConnectionStatus.EXPIRED;
	}
	if (remaining < EXPIRING_WITHIN_MS) {
		return ConnectionStatus.EXPIRING;
	}
	return ConnectionStatus.ACTIVE;
};

const recordTransition = async (
	row: { id: string; userId: string; platform: { key: string } },
	status: ConnectionStatus,
) => {
	if (status !== ConnectionStatus.EXPIRED && status !== ConnectionStatus.REVOKED) {
		return;
	}
	await writeAuditLog({
		actorId: row.userId,
		action: status === ConnectionStatus.EXPIRED ? "CONNECTION_EXPIRED" : "CONNECTION_REVOKED",
		entityType: "SocialConnection",
		entityId: row.id,
		metadata: { platformKey: row.platform.key },
	});
};

const getLifecycleRows = (connectionIds?: string[]) =>
	prisma.socialConnection.findMany({
		where: {
			status: {
				in: [
					ConnectionStatus.ACTIVE,
					ConnectionStatus.EXPIRING,
					ConnectionStatus.EXPIRED,
					ConnectionStatus.REVOKED,
					ConnectionStatus.ERROR,
				],
			},
			...(connectionIds ? { id: { in: connectionIds } } : {}),
		},
		orderBy: { updatedAt: "asc" },
		take: 50,
		include: {
			user: { select: { email: true, name: true } },
			platform: { select: { key: true, name: true } },
		},
	});

type LifecycleRow = Awaited<ReturnType<typeof getLifecycleRows>>[number];

type LifecycleStatus = {
	status: ConnectionStatus;
	expiresAt: Date | null;
	lastErrorCode: string | null;
	lastCheckedAt: Date | null;
};

const isTerminalStatus = (status: ConnectionStatus) =>
	status === ConnectionStatus.EXPIRED ||
	status === ConnectionStatus.REVOKED ||
	status === ConnectionStatus.ERROR;

const initialErrorCode = (row: LifecycleRow, status: ConnectionStatus): string | null => {
	if (row.status === ConnectionStatus.EXPIRED) {
		return row.lastErrorCode ?? "token-expired";
	}
	if (row.status === ConnectionStatus.REVOKED || row.status === ConnectionStatus.ERROR) {
		return row.lastErrorCode;
	}
	return status === ConnectionStatus.EXPIRED ? "token-expired" : null;
};

const statusFromVerification = (
	row: LifecycleRow,
	now: Date,
	result: Awaited<ReturnType<NonNullable<ReturnType<typeof getConnector>>["verify"]>>,
): Pick<LifecycleStatus, "status" | "expiresAt" | "lastErrorCode"> => {
	const expiresAt = result.expiresAt ?? row.expiresAt;
	if (result.ok) {
		return {
			status: statusForExpiry(expiresAt, row.status, now),
			expiresAt,
			lastErrorCode: null,
		};
	}
	if (result.errorCode === "token-expired") {
		return { status: ConnectionStatus.EXPIRED, expiresAt, lastErrorCode: "token-expired" };
	}
	if (result.errorCode === "token-revoked") {
		return { status: ConnectionStatus.REVOKED, expiresAt, lastErrorCode: "token-revoked" };
	}
	if (result.errorCode === "provider-unavailable") {
		return { status: row.status, expiresAt, lastErrorCode: "provider-unavailable" };
	}
	return { status: ConnectionStatus.ERROR, expiresAt, lastErrorCode: result.errorCode ?? "failed" };
};

const inspectConnection = async (row: LifecycleRow, now: Date): Promise<LifecycleStatus> => {
	const status = isTerminalStatus(row.status)
		? row.status
		: statusForExpiry(row.expiresAt, row.status, now);
	const initial: LifecycleStatus = {
		status,
		expiresAt: row.expiresAt,
		lastErrorCode: initialErrorCode(row, status),
		lastCheckedAt: row.lastCheckedAt,
	};
	const stale =
		!row.lastCheckedAt || now.getTime() - row.lastCheckedAt.getTime() >= VERIFY_AFTER_MS;
	const connector = getConnector(row.platform.key);
	const eligible =
		row.status === ConnectionStatus.ACTIVE || row.status === ConnectionStatus.EXPIRING;
	const shouldVerify = stale && connector && eligible && status !== ConnectionStatus.EXPIRED;
	if (!shouldVerify || !connector) {
		return initial;
	}

	try {
		const result = await connector.verify(decrypt(row.accessToken), {
			accountId: row.platformAccountId ?? undefined,
		});
		return {
			...statusFromVerification(row, now, result),
			lastCheckedAt: now,
		};
	} catch {
		return { ...initial, lastCheckedAt: now, lastErrorCode: "provider-unavailable" };
	}
};

const persistLifecycleStatus = async (
	row: LifecycleRow,
	next: LifecycleStatus,
	now: Date,
	sendEmail: NonNullable<LifecycleDependencies["sendReconnectEmail"]>,
) => {
	const shouldNotify = next.status !== ConnectionStatus.ACTIVE && !row.reconnectEmailSentAt;
	await prisma.socialConnection.update({
		where: { id: row.id },
		data: {
			status: next.status,
			expiresAt: next.expiresAt,
			lastCheckedAt: next.lastCheckedAt,
			lastErrorCode: next.lastErrorCode,
			...(shouldNotify ? { reconnectEmailSentAt: now } : {}),
		},
	});
	if (row.status !== next.status) {
		await recordTransition(row, next.status);
	}
	if (!shouldNotify) {
		return;
	}
	try {
		await sendEmail({ to: row.user.email, name: row.user.name, platformName: row.platform.name });
	} catch {
		console.warn("Could not send a social connection reconnect email.");
	}
};

const processLifecycleRows = async (
	rows: LifecycleRow[],
	index: number,
	now: Date,
	sendEmail: NonNullable<LifecycleDependencies["sendReconnectEmail"]>,
): Promise<void> => {
	const row = rows[index];
	if (!row) {
		return;
	}
	const next = await inspectConnection(row, now);
	await persistLifecycleStatus(row, next, now, sendEmail);
	await processLifecycleRows(rows, index + 1, now, sendEmail);
};

/** Daily, bounded lifecycle scan. Exported for deterministic service tests. */
export const runConnectionLifecycle = async (dependencies: LifecycleDependencies = {}) => {
	const now = dependencies.now?.() ?? new Date();
	const sendEmail = dependencies.sendReconnectEmail ?? defaultSendReconnectEmail;
	const rows = await getLifecycleRows(dependencies.connectionIds);
	// Recursive processing keeps provider verification sequential and bounded to 50 rows.
	await processLifecycleRows(rows, 0, now, sendEmail);
	return rows.length;
};

export const registerCronJobs = () => {
	const runWithLock = async () => {
		try {
			const lock = await redisClient.set(LOCK_KEY, randomUUID(), {
				expiration: { type: "EX", value: LOCK_TTL_SECONDS },
				condition: "NX",
			});
			if (!lock) {
				return;
			}
			await runConnectionLifecycle();
		} catch (error) {
			console.warn(
				"Social connection lifecycle scan failed:",
				error instanceof Error ? error.name : "unknown",
			);
		}
	};
	runWithLock();
	cron.schedule("0 3 * * *", runWithLock);
};
