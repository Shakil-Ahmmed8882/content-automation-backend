import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import httpStatus from "http-status";
import config from "../../config";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/appError";
import { writeAuditLog } from "../../utils/audit";

type SignedRequestPayload = { user_id?: string; algorithm?: string };
const FACEBOOK_USER_ID_PATTERN = /^\d{1,32}$/;

const parseSignedRequest = (signedRequest: string): SignedRequestPayload => {
	const [encodedSignature, encodedPayload, extra] = signedRequest.split(".");
	if (!encodedSignature || !encodedPayload || extra || !config.facebook_app_secret) {
		throw new AppError(httpStatus.BAD_REQUEST, "Invalid signed request");
	}
	let signature: Buffer;
	let payload: SignedRequestPayload;
	try {
		signature = Buffer.from(encodedSignature, "base64url");
		payload = JSON.parse(
			Buffer.from(encodedPayload, "base64url").toString("utf8"),
		) as SignedRequestPayload;
	} catch {
		throw new AppError(httpStatus.BAD_REQUEST, "Invalid signed request");
	}
	const expected = createHmac("sha256", config.facebook_app_secret).update(encodedPayload).digest();
	if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
		throw new AppError(httpStatus.BAD_REQUEST, "Invalid signed request");
	}
	if (
		payload.algorithm?.toUpperCase() !== "HMAC-SHA256" ||
		!FACEBOOK_USER_ID_PATTERN.test(payload.user_id ?? "")
	) {
		throw new AppError(httpStatus.BAD_REQUEST, "Invalid signed request");
	}
	return payload;
};

const facebookRowsForUser = async (facebookUserId: string) =>
	prisma.socialConnection.findMany({
		where: {
			platform: { key: "facebook" },
			metadata: { path: ["facebookUserId"], equals: facebookUserId },
		},
		select: { id: true, userId: true, status: true },
	});

const deauthorize = async (signedRequest: string) => {
	const { user_id: facebookUserId } = parseSignedRequest(signedRequest);
	const rows = await facebookRowsForUser(facebookUserId as string);
	if (rows.length) {
		await prisma.socialConnection.updateMany({
			where: { id: { in: rows.map((row) => row.id) } },
			data: { status: "REVOKED", lastErrorCode: "token-revoked", lastCheckedAt: new Date() },
		});
		await Promise.all(
			rows.map((row) =>
				writeAuditLog({
					actorId: row.userId,
					action: "CONNECTION_REVOKED",
					entityType: "SocialConnection",
					entityId: row.id,
					metadata: { source: "facebook-deauthorize" },
				}),
			),
		);
	}
};

const requestDataDeletion = async (signedRequest: string) => {
	const { user_id: facebookUserId } = parseSignedRequest(signedRequest);
	const rows = await facebookRowsForUser(facebookUserId as string);
	const confirmationCode = randomUUID();
	await prisma.$transaction([
		prisma.socialConnection.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } }),
		prisma.facebookDataDeletion.create({ data: { confirmationCode, status: "COMPLETED" } }),
	]);
	await Promise.all(
		rows.map((row) =>
			writeAuditLog({
				actorId: null,
				action: "CONNECTION_DELETED_BY_PROVIDER",
				entityType: "SocialConnection",
				entityId: row.id,
				metadata: { source: "facebook-data-deletion" },
			}),
		),
	);
	const url = new URL("/data-deletion/status", config.frontend_urls[0]);
	url.searchParams.set("code", confirmationCode);
	return { url: url.toString(), confirmation_code: confirmationCode };
};

const deletionStatus = async (code: string) => {
	const record = await prisma.facebookDataDeletion.findUnique({
		where: { confirmationCode: code },
		select: { status: true, createdAt: true, completedAt: true },
	});
	if (!record) {
		throw new AppError(httpStatus.NOT_FOUND, "Deletion request not found");
	}
	return record;
};

export const LegalService = { deauthorize, requestDataDeletion, deletionStatus };
