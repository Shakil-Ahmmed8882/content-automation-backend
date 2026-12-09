import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../../src/app";
import config from "../../src/app/config";
import { prisma } from "../../src/app/lib/prisma";
import { ConnectionService } from "../../src/app/module/connection/connection.service";
import { createVerifiedUser } from "../helpers/authUser";
import { deleteUsersByEmail } from "../helpers/db";

const runId = randomUUID();
const email = `e2e-legal-${runId}@example.com`;
const facebookUserId = `${Date.now()}73`;
const testAppSecret = "legal-callback-test-secret";
const originalAppSecret = config.facebook_app_secret;
let userId = "";
let connectionId = "";

const createSignedRequest = (facebookId: string, secret = testAppSecret) => {
	const payload = Buffer.from(
		JSON.stringify({ algorithm: "HMAC-SHA256", user_id: facebookId }),
	).toString("base64url");
	const signature = createHmac("sha256", secret).update(payload).digest("base64url");
	return `${signature}.${payload}`;
};

beforeAll(async () => {
	config.facebook_app_secret = testAppSecret;
	await createVerifiedUser(email);
	const user = await prisma.user.findUniqueOrThrow({ where: { email } });
	userId = user.id;
	const platform = await prisma.platform.findUniqueOrThrow({ where: { key: "facebook" } });
	const connection = await ConnectionService.storeConnection(userId, platform.id, {
		platformAccountId: `legal-page-${runId}`,
		platformAccountName: "Legal test Page",
		accountType: "PAGE",
		accessToken: "encrypted-page-token-for-legal-test",
		metadata: { facebookUserId },
	});
	connectionId = connection.id;
});

afterAll(async () => {
	if (userId) await prisma.user.deleteMany({ where: { id: userId } });
	await deleteUsersByEmail([email]);
	config.facebook_app_secret = originalAppSecret;
});

describe("Facebook legal callbacks", () => {
	it("rejects a tampered HMAC, revokes on deauthorize, and deletes data with a status code", async () => {
		const signedRequest = createSignedRequest(facebookUserId);
		const [signature, payload] = signedRequest.split(".") as [string, string];
		const badSignature = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
		const tampered = await request(app)
			// biome-ignore lint/security/noSecrets: This fixed local route path is not a credential.
			.post("/api/v1/legal/facebook/deauthorize")
			.send({ signed_request: `${badSignature}.${payload}` });
		expect(tampered.status).toBe(400);
		expect(
			(await prisma.socialConnection.findUniqueOrThrow({ where: { id: connectionId } })).status,
		).toBe("ACTIVE");

		const deauthorize = await request(app)
			// biome-ignore lint/security/noSecrets: This fixed local route path is not a credential.
			.post("/api/v1/legal/facebook/deauthorize")
			.send({ signed_request: signedRequest });
		expect(deauthorize.status).toBe(200);
		expect(
			(await prisma.socialConnection.findUniqueOrThrow({ where: { id: connectionId } })).status,
		).toBe("REVOKED");

		const deletion = await request(app)
			// biome-ignore lint/security/noSecrets: This fixed local route path is not a credential.
			.post("/api/v1/legal/facebook/data-deletion")
			.send({ signed_request: signedRequest });
		expect(deletion.status).toBe(200);
		expect(deletion.body).toEqual({
			url: expect.stringContaining("/data-deletion/status?code="),
			confirmation_code: expect.any(String),
		});
		expect(await prisma.socialConnection.findUnique({ where: { id: connectionId } })).toBeNull();

		const status = await request(app).get(
			`/api/v1/legal/data-deletion/${deletion.body.confirmation_code}`,
		);
		expect(status.status).toBe(200);
		expect(status.body.data.status).toBe("COMPLETED");
	});
});
