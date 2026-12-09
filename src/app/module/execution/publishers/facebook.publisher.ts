import httpStatus from "http-status";
import config from "../../../config";
import { decrypt } from "../../../lib/crypto";
import { redactForLog } from "../../connection/connection.utils";
import type { IPublishResult, IPublisherConnection, SocialPublisher } from "./publisher.interface";
import { PublishError } from "./publisher.interface";

const apiBase = () => `https://graph.facebook.com/${config.facebook_api_version}`;

type FacebookPublishErrorBody = {
	error?: { code?: number; error_subcode?: number; message?: string };
};

const mapFacebookPublishError = (body: FacebookPublishErrorBody) => {
	const code = body.error?.code;
	const subcode = body.error?.error_subcode;
	console.error("[publishing] Facebook provider request failed:", redactForLog(body));
	if (code === 190 && [463, 467].includes(subcode ?? -1)) {
		return new PublishError(
			httpStatus.UNAUTHORIZED,
			"Facebook needs to be reconnected.",
			"token-expired",
		);
	}
	if (code === 190 && [458, 460].includes(subcode ?? -1)) {
		return new PublishError(
			httpStatus.UNAUTHORIZED,
			"Facebook access was removed. Reconnect the Page.",
			"token-revoked",
		);
	}
	if ([200, 10, 299].includes(code ?? -1)) {
		return new PublishError(
			httpStatus.FORBIDDEN,
			"Facebook did not allow this post. Check Page permissions.",
			"permission-missing",
		);
	}
	if ([4, 17, 32, 613].includes(code ?? -1)) {
		return new PublishError(
			httpStatus.TOO_MANY_REQUESTS,
			"Facebook is rate limiting posts. Try again later.",
			"rate-limited",
		);
	}
	if ([368, 506].includes(code ?? -1)) {
		return new PublishError(
			httpStatus.BAD_REQUEST,
			"Facebook rejected this post's content.",
			"content-rejected",
		);
	}
	return new PublishError(
		httpStatus.BAD_GATEWAY,
		"Facebook could not publish this post.",
		"provider-error",
	);
};

const providerPost = async (url: string, body: URLSearchParams) => {
	try {
		const response = await fetch(url, { method: "POST", body });
		if (!response.ok) {
			const error = (await response.json().catch(() => ({}))) as FacebookPublishErrorBody;
			throw mapFacebookPublishError(error);
		}
		return response;
	} catch (error) {
		if (error instanceof PublishError) throw error;
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"Facebook could not publish this post.",
			"provider-error",
		);
	}
};

const publish = async (
	content: string,
	imageUrl: string | null,
	connection: IPublisherConnection,
): Promise<IPublishResult> => {
	if (!connection.platformAccountId) {
		throw new PublishError(
			httpStatus.BAD_REQUEST,
			"Reconnect Facebook before publishing.",
			"no-account",
		);
	}
	const pageToken = decrypt(connection.accessToken);
	const pageId = connection.platformAccountId;
	if (imageUrl) {
		const response = await providerPost(
			`${apiBase()}/${pageId}/photos`,
			new URLSearchParams({ url: imageUrl, caption: content, access_token: pageToken }),
		);
		const created = (await response.json().catch(() => ({}))) as { id?: string; post_id?: string };
		const externalPostId = created.post_id ?? created.id ?? "";
		return {
			externalPostId,
			externalPostUrl: externalPostId ? `https://www.facebook.com/${externalPostId}` : undefined,
		};
	}
	const response = await providerPost(
		`${apiBase()}/${pageId}/feed`,
		new URLSearchParams({ message: content, access_token: pageToken }),
	);
	const created = (await response.json().catch(() => ({}))) as { id?: string };
	const externalPostId = created.id ?? "";
	return {
		externalPostId,
		externalPostUrl: externalPostId ? `https://www.facebook.com/${externalPostId}` : undefined,
	};
};

export const facebookPublisher: SocialPublisher = { key: "facebook", publish };
