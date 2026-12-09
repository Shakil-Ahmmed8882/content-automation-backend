import httpStatus from "http-status";
import type { Prisma } from "../../../generated/prisma/client";
import { ConnectionStatus, PlatformStatus } from "../../../generated/prisma/enums";
import { decrypt, encrypt } from "../../lib/crypto";
import { prisma } from "../../lib/prisma";
import { redisClient } from "../../lib/redis";
import { AppError } from "../../utils/appError";
import { writeAuditLog } from "../../utils/audit";
import { FB_PAGE_SELECTION_TTL_SECONDS, facebookPageSelectionKey } from "./connection.constant";
import { ConnectorError } from "./connection.interface";
import type {
	ICallbackResult,
	IConnectorConnection,
	IFacebookPageSelection,
} from "./connection.interface";
import { consumeOAuthState, issueOAuthState, OAuthCallbackError } from "./connection.utils";
import { connectionDaysLeft, effectiveConnectionStatus, isPublishable } from "./connection.status";
import { getConnector } from "./connectors";

const FACEBOOK_KEY = "facebook";

/** Public view of a connection — platform, account name, derived status, and
 * expiry. NEVER includes tokens (spec: tokens must never reach a client). */
const toPublicConnection = (row: {
	id: string;
	platformAccountId: string | null;
	platformAccountName: string | null;
	accountType: "PROFILE" | "PAGE" | "ORGANIZATION";
	expiresAt: Date | null;
	grantedScopes: string[];
	status: ConnectionStatus;
	lastCheckedAt: Date | null;
	lastErrorCode: string | null;
	isDefault: boolean;
	createdAt: Date;
	platform: { key: string; name: string };
}) => {
	const health = {
		status: row.status,
		expiresAt: row.expiresAt,
		platformAccountId: row.platformAccountId,
		grantedScopes: row.grantedScopes,
	};
	const requiredScopes = getConnector(row.platform.key)?.requiredScopes ?? [];
	return {
		id: row.id,
		platform: { key: row.platform.key, name: row.platform.name },
		platformAccountName: row.platformAccountName,
		accountType: row.accountType,
		status: row.status,
		effectiveStatus: effectiveConnectionStatus(health),
		expiresAt: row.expiresAt,
		daysLeft: connectionDaysLeft(row.expiresAt),
		grantedScopes: row.grantedScopes,
		lastCheckedAt: row.lastCheckedAt,
		lastErrorCode: row.lastErrorCode,
		isDefault: row.isDefault,
		isPublishable: isPublishable(health, requiredScopes),
		createdAt: row.createdAt,
	};
};

const getLivePlatformOrThrow = async (platformKey: string) => {
	const platform = await prisma.platform.findUnique({ where: { key: platformKey } });
	if (!platform) {
		throw new AppError(httpStatus.NOT_FOUND, "Platform not found");
	}
	if (platform.status !== PlatformStatus.LIVE) {
		throw new AppError(httpStatus.BAD_REQUEST, "This platform is not available to connect yet");
	}
	return platform;
};

/** Encrypts tokens and upserts one provider account. Existing rows retain their
 * default selection; a user's first account for a platform becomes the default. */
const storeConnection = async (userId: string, platformId: string, conn: IConnectorConnection) => {
	const platform = await prisma.platform.findUniqueOrThrow({
		where: { id: platformId },
		select: { key: true },
	});
	const requiredScopes = getConnector(platform.key)?.requiredScopes ?? [];
	const data = {
		platformAccountId: conn.platformAccountId ?? null,
		platformAccountName: conn.platformAccountName ?? null,
		accountType: conn.accountType ?? (platform.key === FACEBOOK_KEY ? "PAGE" : "PROFILE"),
		accessToken: encrypt(conn.accessToken),
		refreshToken: conn.refreshToken ? encrypt(conn.refreshToken) : null,
		expiresAt: conn.expiresAt ?? null,
		grantedScopes: conn.grantedScopes ?? requiredScopes,
		status: ConnectionStatus.ACTIVE,
		lastCheckedAt: new Date(),
		lastErrorCode: null,
		reconnectEmailSentAt: null,
		isDefault: true,
		...(conn.metadata ? { metadata: conn.metadata as Prisma.InputJsonValue } : {}),
	};

	let reconnected = false;
	const row = await prisma
		.$transaction(async (tx) => {
			const where = {
				userId,
				platformId,
				platformAccountId: conn.platformAccountId ?? null,
			};
			const existing = await tx.socialConnection.findFirst({ where });
			reconnected = Boolean(existing);
			const currentDefault = await tx.socialConnection.findFirst({
				where: { userId, platformId, isDefault: true },
				select: { id: true },
			});
			const isDefault = existing?.isDefault ?? !currentDefault;
			if (conn.platformAccountId) {
				return tx.socialConnection.upsert({
					where: {
						userId_platformId_platformAccountId: {
							userId,
							platformId,
							platformAccountId: conn.platformAccountId,
						},
					},
					create: {
						userId,
						platformId,
						...data,
						platformAccountId: conn.platformAccountId,
						isDefault,
					},
					update: { ...data, isDefault },
					include: { platform: { select: { key: true, name: true } } },
				});
			}
			if (existing) {
				return tx.socialConnection.update({
					where: { id: existing.id },
					data: { ...data, isDefault },
					include: { platform: { select: { key: true, name: true } } },
				});
			}
			return tx.socialConnection.create({
				data: { userId, platformId, ...data, platformAccountId: null, isDefault },
				include: { platform: { select: { key: true, name: true } } },
			});
		})
		.catch((error: unknown) => {
			if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
				throw new ConnectorError(
					httpStatus.CONFLICT,
					"That social account is already connected to another user.",
					"account-in-use",
				);
			}
			throw error;
		});
	await writeAuditLog({
		actorId: userId,
		action: reconnected ? "CONNECTION_RECONNECTED" : "CONNECTION_CONNECTED",
		entityType: "SocialConnection",
		entityId: row.id,
		metadata: { platformKey: platform.key },
	});
	return toPublicConnection(row);
};

const scopesForCallback = (result: ICallbackResult, requiredScopes: string[]) => {
	if (result.kind === "connection") {
		return result.connection.grantedScopes ?? requiredScopes;
	}
	if (result.kind === "select-page") {
		return result.grantedScopes ?? requiredScopes;
	}
	return requiredScopes;
};

/** GET /connections — the caller's connections, tokens omitted. */
const listConnections = async (userId: string) => {
	const rows = await prisma.socialConnection.findMany({
		where: { userId },
		include: { platform: { select: { key: true, name: true } } },
		orderBy: [{ platformId: "asc" }, { isDefault: "desc" }, { createdAt: "asc" }],
	});
	return rows.map(toPublicConnection);
};

type ConnectionVerifier = NonNullable<ReturnType<typeof getConnector>>;
type ConnectionVerification = Awaited<ReturnType<ConnectionVerifier["verify"]>>;

const checkedStatusForExpiry = (expiresAt: Date | null, now: Date) => {
	if (!expiresAt) {
		return ConnectionStatus.ACTIVE;
	}
	const remaining = expiresAt.getTime() - now.getTime();
	if (remaining <= 0) {
		return ConnectionStatus.EXPIRED;
	}
	if (remaining < 7 * 24 * 60 * 60 * 1000) {
		return ConnectionStatus.EXPIRING;
	}
	return ConnectionStatus.ACTIVE;
};

const verifyStoredConnection = async (
	connector: ConnectionVerifier,
	row: { accessToken: string; platformAccountId: string | null },
): Promise<ConnectionVerification> => {
	try {
		return await connector.verify(decrypt(row.accessToken), {
			accountId: row.platformAccountId ?? undefined,
		});
	} catch (error) {
		return {
			ok: false,
			scopes: [],
			errorCode: error instanceof ConnectorError ? "provider-unavailable" : "failed",
		};
	}
};

const resolveCheckStatus = (
	verification: ConnectionVerification,
	previousStatus: ConnectionStatus,
	storedExpiresAt: Date | null,
	now: Date,
) => {
	const expiresAt = verification.expiresAt ?? storedExpiresAt;
	if (verification.ok) {
		const status = checkedStatusForExpiry(expiresAt, now);
		return { status, expiresAt, lastErrorCode: null };
	}
	if (verification.errorCode === "token-expired") {
		return { status: ConnectionStatus.EXPIRED, expiresAt, lastErrorCode: verification.errorCode };
	}
	if (verification.errorCode === "token-revoked") {
		return { status: ConnectionStatus.REVOKED, expiresAt, lastErrorCode: verification.errorCode };
	}
	return {
		status:
			verification.errorCode === "provider-unavailable" ? previousStatus : ConnectionStatus.ERROR,
		expiresAt,
		lastErrorCode: verification.errorCode ?? null,
	};
};

/** POST /connections/:id/check -- verifies only the authenticated owner's row. */
const checkConnection = async (userId: string, connectionId: string) => {
	const row = await prisma.socialConnection.findFirst({
		where: { id: connectionId, userId },
		include: { platform: { select: { key: true, name: true } } },
	});
	if (!row) {
		throw new AppError(httpStatus.NOT_FOUND, "Connection not found");
	}
	const connector = getConnector(row.platform.key);
	if (!connector) {
		throw new AppError(httpStatus.NOT_IMPLEMENTED, "No integration is wired for this platform yet");
	}
	const now = new Date();
	const verification = await verifyStoredConnection(connector, row);
	const check = resolveCheckStatus(verification, row.status, row.expiresAt, now);

	const updated = await prisma.socialConnection.update({
		where: { id: row.id },
		data: {
			status: check.status,
			expiresAt: check.expiresAt,
			grantedScopes: verification.scopes.length ? verification.scopes : row.grantedScopes,
			lastCheckedAt: now,
			lastErrorCode: check.lastErrorCode,
		},
		include: { platform: { select: { key: true, name: true } } },
	});
	if (
		row.status !== check.status &&
		(check.status === ConnectionStatus.EXPIRED || check.status === ConnectionStatus.REVOKED)
	) {
		await writeAuditLog({
			actorId: userId,
			action:
				check.status === ConnectionStatus.EXPIRED ? "CONNECTION_EXPIRED" : "CONNECTION_REVOKED",
			entityType: "SocialConnection",
			entityId: row.id,
			metadata: { platformKey: row.platform.key },
		});
	}
	return toPublicConnection(updated);
};

/** GET /connections/:platform/connect — LIVE-only; issues state, returns the
 * provider's OAuth URL. */
const startConnect = async (
	userId: string,
	platformKey: string,
	options: {
		reconnect?: boolean;
		reconnectId?: string;
		returnTo?: "connections" | "composer";
	} = {},
) => {
	const platform = await getLivePlatformOrThrow(platformKey);

	const connector = getConnector(platformKey);
	if (!connector) {
		throw new AppError(httpStatus.NOT_IMPLEMENTED, "No integration is wired for this platform yet");
	}

	if (options.reconnectId) {
		const owned = await prisma.socialConnection.findFirst({
			where: { id: options.reconnectId, userId, platformId: platform.id },
			select: { id: true },
		});
		if (!owned) throw new AppError(httpStatus.NOT_FOUND, "Connection not found");
	}
	const returnTo = options.returnTo === "composer" ? "composer" : "connections";
	const state = await issueOAuthState({
		userId,
		platformKey,
		...(options.reconnectId ? { connectionId: options.reconnectId } : {}),
		returnTo,
	});
	return {
		authUrl: connector.buildAuthUrl(state, {
			reconnect: options.reconnect === true || Boolean(options.reconnectId),
		}),
	};
};

/** GET /connections/:platform/callback — validates state (CSRF), exchanges the
 * code, and stores an encrypted connection. For Facebook with multiple Pages it
 * returns the Pages to choose from instead (design D4). */
const handleCallback = async (
	platformKey: string,
	code: string | undefined,
	state: string | undefined,
) => {
	const statePayload = await consumeOAuthState(state);
	if (!statePayload || statePayload.platformKey !== platformKey) {
		throw new OAuthCallbackError(
			httpStatus.BAD_REQUEST,
			"Invalid or expired OAuth state",
			"invalid-state",
		);
	}
	if (!code) {
		throw new OAuthCallbackError(
			httpStatus.BAD_REQUEST,
			"Missing authorization code",
			"missing-code",
		);
	}

	const { userId, returnTo } = statePayload;
	const platform = await getLivePlatformOrThrow(platformKey);
	const connector = getConnector(platformKey);
	if (!connector) {
		throw new AppError(httpStatus.NOT_IMPLEMENTED, "No integration is wired for this platform yet");
	}

	const result = await connector.handleCallback(code);
	const grantedScopes = scopesForCallback(result, connector.requiredScopes);
	if (connector.requiredScopes.some((scope) => !grantedScopes.includes(scope))) {
		throw new ConnectorError(
			httpStatus.FORBIDDEN,
			"You did not allow all the permissions needed to connect and publish.",
			"permission-denied",
		);
	}

	if (result.kind === "connection") {
		const connection = await storeConnection(userId, platform.id, {
			...result.connection,
			grantedScopes,
		});
		return { kind: "connected" as const, connection, returnTo };
	}
	if (result.kind === "no-pages") {
		return { kind: "no-pages" as const, returnTo };
	}

	// Two-step (Facebook): hold the transient user token + Pages while the user
	// selects. Auto-select when exactly one Page (spec allows it).
	if (result.pages.length === 1) {
		const page = result.pages[0];
		if (!page) {
			throw new AppError(httpStatus.BAD_GATEWAY, "No Facebook Page returned");
		}
		const connection = await storeConnection(userId, platform.id, {
			platformAccountId: page.id,
			platformAccountName: page.name,
			accountType: "PAGE",
			accessToken: page.accessToken,
			grantedScopes,
			expiresAt: page.expiresAt ?? undefined,
			metadata: {
				...(page.metadata ?? {}),
				...(result.facebookUserId ? { facebookUserId: result.facebookUserId } : {}),
			},
		});
		return { kind: "connected" as const, connection, returnTo };
	}

	const selection: IFacebookPageSelection = {
		userTokenEncrypted: encrypt(result.userToken),
		userTokenExpiresAt: result.userTokenExpiresAt?.toISOString(),
		facebookUserId: result.facebookUserId,
		grantedScopes,
		pages: result.pages.map((page) => ({
			id: page.id,
			name: page.name,
			category: page.category,
			expiresAt: page.expiresAt?.toISOString() ?? null,
			metadata: page.metadata,
			accessTokenEncrypted: encrypt(page.accessToken),
		})),
	};
	await redisClient.set(facebookPageSelectionKey(userId), JSON.stringify(selection), {
		expiration: { type: "EX", value: FB_PAGE_SELECTION_TTL_SECONDS },
	});

	return {
		kind: "select-page" as const,
		pages: result.pages.map((page) => ({ id: page.id, name: page.name, category: page.category })),
		returnTo,
	};
};

const readPageSelectionOrThrow = async (userId: string): Promise<IFacebookPageSelection> => {
	const raw = await redisClient.get(facebookPageSelectionKey(userId));
	if (!raw) {
		throw new AppError(
			httpStatus.BAD_REQUEST,
			"No Facebook Page selection in progress. Start connecting Facebook first.",
		);
	}
	return JSON.parse(raw) as IFacebookPageSelection;
};

/** GET /connections/facebook/pages — the Pages held from the callback, no tokens. */
const listFacebookPages = async (userId: string) => {
	const selection = await readPageSelectionOrThrow(userId);
	return selection.pages.map(({ id, name, category }) => ({ id, name, category }));
};

/** POST /connections/facebook/select-page — store the chosen Page's token as
 * the connection, then clear the transient stash. */
const selectFacebookPage = async (userId: string, pageId: string) => {
	const selection = await readPageSelectionOrThrow(userId);
	const page = selection.pages.find((candidate) => candidate.id === pageId);
	if (!page) {
		throw new AppError(httpStatus.BAD_REQUEST, "That Page is not among your available Pages");
	}

	const platform = await getLivePlatformOrThrow(FACEBOOK_KEY);
	// The Page token was encrypted in Redis; decrypt only to re-store it on the
	// connection (storeConnection re-encrypts) — it never leaves the server.
	const connection = await storeConnection(userId, platform.id, {
		platformAccountId: page.id,
		platformAccountName: page.name,
		accountType: "PAGE",
		accessToken: decrypt(page.accessTokenEncrypted),
		grantedScopes: selection.grantedScopes,
		expiresAt: page.expiresAt ? new Date(page.expiresAt) : undefined,
		metadata: {
			...(page.metadata ?? {}),
			...(selection.facebookUserId ? { facebookUserId: selection.facebookUserId } : {}),
		},
	});

	await redisClient.del(facebookPageSelectionKey(userId));
	return connection;
};

/** DELETE /connections/:platform — hard-delete so the secret is physically
 * removed (design D5). */
const selectFacebookPages = async (userId: string, requestedPageIds: string[]) => {
	const selection = await readPageSelectionOrThrow(userId);
	const pageIds = [...new Set(requestedPageIds)];
	if (
		pageIds.length === 0 ||
		pageIds.some((id) => !selection.pages.some((page) => page.id === id))
	) {
		throw new AppError(httpStatus.BAD_REQUEST, "That Page is not among your available Pages");
	}
	const platform = await getLivePlatformOrThrow(FACEBOOK_KEY);
	const pages = pageIds.map((id) => selection.pages.find((page) => page.id === id)!);
	const reconnectedIds = new Set<string>();
	const ids = await prisma
		.$transaction(async (tx) => {
			const savedIds: string[] = [];
			for (const page of pages) {
				const existing = await tx.socialConnection.findFirst({
					where: { userId, platformId: platform.id, platformAccountId: page.id },
					select: { id: true, isDefault: true },
				});
				const currentDefault = await tx.socialConnection.findFirst({
					where: { userId, platformId: platform.id, isDefault: true },
					select: { id: true },
				});
				const data = {
					platformAccountName: page.name,
					accountType: "PAGE" as const,
					accessToken: encrypt(decrypt(page.accessTokenEncrypted)),
					expiresAt: page.expiresAt ? new Date(page.expiresAt) : null,
					grantedScopes: selection.grantedScopes,
					status: ConnectionStatus.ACTIVE,
					lastCheckedAt: new Date(),
					lastErrorCode: null,
					reconnectEmailSentAt: null,
					isDefault: existing?.isDefault ?? !currentDefault,
					metadata: {
						...(page.metadata ?? {}),
						...(selection.facebookUserId ? { facebookUserId: selection.facebookUserId } : {}),
					} as Prisma.InputJsonValue,
				};
				const saved = await tx.socialConnection.upsert({
					where: {
						userId_platformId_platformAccountId: {
							userId,
							platformId: platform.id,
							platformAccountId: page.id,
						},
					},
					create: {
						userId,
						platformId: platform.id,
						platformAccountId: page.id,
						...data,
					},
					update: data,
					select: { id: true },
				});
				if (existing) reconnectedIds.add(saved.id);
				savedIds.push(saved.id);
			}
			return savedIds;
		})
		.catch((error: unknown) => {
			if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
				throw new ConnectorError(
					httpStatus.CONFLICT,
					"That social account is already connected to another user.",
					"account-in-use",
				);
			}
			throw error;
		});
	const rows = await prisma.socialConnection.findMany({
		where: { id: { in: ids } },
		include: { platform: { select: { key: true, name: true } } },
	});
	await redisClient.del(facebookPageSelectionKey(userId));
	for (const row of rows) {
		await writeAuditLog({
			actorId: userId,
			action: reconnectedIds.has(row.id) ? "CONNECTION_RECONNECTED" : "CONNECTION_CONNECTED",
			entityType: "SocialConnection",
			entityId: row.id,
			metadata: { platformKey: FACEBOOK_KEY },
		});
	}
	return rows.map(toPublicConnection);
};

const disconnect = async (userId: string, platformKey: string) => {
	const platform = await prisma.platform.findUnique({ where: { key: platformKey } });
	if (!platform) {
		throw new AppError(httpStatus.NOT_FOUND, "Platform not found");
	}

	const existing = await prisma.socialConnection.findMany({
		where: { userId, platformId: platform.id },
		select: { id: true },
	});
	if (existing.length === 0) {
		throw new AppError(httpStatus.NOT_FOUND, "You are not connected to this platform");
	}

	await prisma.socialConnection.deleteMany({ where: { id: { in: existing.map(({ id }) => id) } } });
};

const disconnectById = async (userId: string, connectionId: string) => {
	const existing = await prisma.socialConnection.findFirst({
		where: { id: connectionId, userId },
		include: { platform: { select: { key: true } } },
	});
	if (!existing) throw new AppError(httpStatus.NOT_FOUND, "Connection not found");
	await prisma.socialConnection.delete({ where: { id: existing.id } });
	await writeAuditLog({
		actorId: userId,
		action: "CONNECTION_DISCONNECTED",
		entityType: "SocialConnection",
		entityId: existing.id,
		metadata: { platformKey: existing.platform.key },
	});
};

const setDefaultConnection = async (userId: string, connectionId: string) => {
	const owned = await prisma.socialConnection.findFirst({
		where: { id: connectionId, userId },
		include: { platform: { select: { key: true, name: true } } },
	});
	if (!owned) throw new AppError(httpStatus.NOT_FOUND, "Connection not found");
	const [, updated] = await prisma.$transaction([
		prisma.socialConnection.updateMany({
			where: { userId, platformId: owned.platformId },
			data: { isDefault: false },
		}),
		prisma.socialConnection.update({
			where: { id: owned.id },
			data: { isDefault: true },
			include: { platform: { select: { key: true, name: true } } },
		}),
	]);
	return toPublicConnection(updated);
};

export const ConnectionService = {
	listConnections,
	checkConnection,
	startConnect,
	handleCallback,
	listFacebookPages,
	selectFacebookPage,
	selectFacebookPages,
	disconnect,
	disconnectById,
	setDefaultConnection,
	// exported for direct use in tests (seeding connections without live OAuth)
	storeConnection,
};
