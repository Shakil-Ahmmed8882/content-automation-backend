import httpStatus from "http-status";
import type { ConnectionStatus } from "../../../generated/prisma/enums";
import { AppError } from "../../utils/appError";

const EXPIRING_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

export type ConnectionPublicErrorCode =
	| "CONNECTION_EXPIRED"
	| "CONNECTION_REVOKED"
	| "CONNECTION_MISSING"
	| "PERMISSION_MISSING"
	| "CONNECTION_ERROR";

export interface IConnectionHealth {
	status: ConnectionStatus;
	expiresAt: Date | null;
	platformAccountId: string | null;
	grantedScopes: string[];
}

export const effectiveConnectionStatus = (
	connection: Pick<IConnectionHealth, "status" | "expiresAt">,
	now = Date.now(),
): ConnectionStatus => {
	if (connection.status === "REVOKED" || connection.status === "ERROR") {
		return connection.status;
	}
	if (connection.expiresAt) {
		const msRemaining = connection.expiresAt.getTime() - now;
		if (msRemaining <= 0) {
			return "EXPIRED";
		}
		if (msRemaining < EXPIRING_WITHIN_MS) {
			return "EXPIRING";
		}
	}
	return connection.status;
};

export const connectionDaysLeft = (expiresAt: Date | null, now = Date.now()): number | null => {
	if (!expiresAt) {
		return null;
	}
	return Math.max(0, Math.ceil((expiresAt.getTime() - now) / (24 * 60 * 60 * 1000)));
};

export const connectionPublishBlockCode = (
	connection: IConnectionHealth,
	requiredScopes: string[],
	now = Date.now(),
): ConnectionPublicErrorCode | null => {
	const status = effectiveConnectionStatus(connection, now);
	if (status === "EXPIRED") {
		return "CONNECTION_EXPIRED";
	}
	if (status === "REVOKED") {
		return "CONNECTION_REVOKED";
	}
	if (status === "ERROR") {
		return "CONNECTION_ERROR";
	}
	if (!connection.platformAccountId) {
		return "CONNECTION_MISSING";
	}
	if (requiredScopes.some((scope) => !connection.grantedScopes.includes(scope))) {
		return "PERMISSION_MISSING";
	}
	return null;
};

export const isPublishable = (connection: IConnectionHealth, requiredScopes: string[]) =>
	connectionPublishBlockCode(connection, requiredScopes) === null;

export class ConnectionPublishError extends AppError {
	readonly code: ConnectionPublicErrorCode;
	readonly platformKey: string;

	constructor(platformKey: string, code: ConnectionPublicErrorCode, displayName?: string) {
		const platformName = displayName ?? (platformKey === "facebook" ? "Facebook" : "LinkedIn");
		let message = `Reconnect ${platformName} before publishing.`;
		if (code === "PERMISSION_MISSING") {
			message = `Reconnect ${platformName} and allow the posting permissions before publishing.`;
		}
		super(httpStatus.BAD_REQUEST, message);
		this.code = code;
		this.platformKey = platformKey;
	}
}
