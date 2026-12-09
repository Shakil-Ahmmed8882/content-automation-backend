import httpStatus from "http-status";
import config from "../../../config";
import { decrypt } from "../../../lib/crypto";
import type { IPublishResult, IPublisherConnection, SocialPublisher } from "./publisher.interface";
import { PublishError } from "./publisher.interface";

const REST_POSTS_URL = "https://api.linkedin.com/rest/posts";
const REST_IMAGES_URL = "https://api.linkedin.com/rest/images?action=initializeUpload";
const UGC_POSTS_URL = "https://api.linkedin.com/v2/ugcPosts";
const REGISTER_UPLOAD_URL = "https://api.linkedin.com/v2/assets?action=registerUpload";
const RESTLI_PROTOCOL_HEADER = "X-Restli-Protocol-Version";

/** LinkedIn's commentary format reserves these characters for inline markup. */
export const escapeLinkedInText = (text: string) => text.replace(/([|{}@[\]()<>#\\*_~])/g, "\\$1");

const linkedinError = (status: number): PublishError => {
	if (status === 401)
		return new PublishError(
			httpStatus.UNAUTHORIZED,
			"LinkedIn needs to be reconnected.",
			"token-expired",
		);
	if (status === 403)
		return new PublishError(
			httpStatus.FORBIDDEN,
			"LinkedIn did not allow this post. Reconnect and check posting permissions.",
			"permission-missing",
		);
	if (status === 429)
		return new PublishError(
			httpStatus.TOO_MANY_REQUESTS,
			"LinkedIn is rate limiting posts. Try again later.",
			"rate-limited",
		);
	if (status === 400 || status === 422)
		return new PublishError(
			httpStatus.BAD_REQUEST,
			"LinkedIn rejected this post's content.",
			"content-rejected",
		);
	return new PublishError(
		httpStatus.BAD_GATEWAY,
		"LinkedIn could not publish this post.",
		"provider-error",
	);
};

const restHeaders = (accessToken: string, json = true) => ({
	Authorization: `Bearer ${accessToken}`,
	...(json ? { "Content-Type": "application/json" } : {}),
	"Linkedin-Version": config.linkedin_api_version ?? "202611",
	[RESTLI_PROTOCOL_HEADER]: "2.0.0",
});

const fetchProvider = async (url: string, init: RequestInit) => {
	try {
		const response = await fetch(url, init);
		if (!response.ok) throw linkedinError(response.status);
		return response;
	} catch (error) {
		if (error instanceof PublishError) throw error;
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn could not publish this post.",
			"provider-error",
		);
	}
};

const uploadPostImage = async (
	accessToken: string,
	authorUrn: string,
	imageUrl: string,
): Promise<string> => {
	let source: Response;
	try {
		source = await fetch(imageUrl);
	} catch {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"Could not fetch the post image to publish to LinkedIn.",
			"provider-error",
		);
	}
	if (!source.ok) {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"Could not fetch the post image to publish to LinkedIn.",
			"provider-error",
		);
	}
	const bytes = Buffer.from(await source.arrayBuffer());
	const initialized = await fetchProvider(REST_IMAGES_URL, {
		method: "POST",
		headers: restHeaders(accessToken),
		body: JSON.stringify({ initializeUploadRequest: { owner: authorUrn } }),
	});
	const initBody = (await initialized.json().catch(() => ({}))) as {
		value?: { uploadUrl?: string; image?: string };
	};
	const uploadUrl = initBody.value?.uploadUrl;
	const imageUrn = initBody.value?.image;
	if (!uploadUrl || !imageUrn) {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn did not return an image upload target.",
			"provider-error",
		);
	}
	await fetchProvider(uploadUrl, {
		method: "PUT",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": source.headers.get("content-type") ?? "application/octet-stream",
		},
		body: bytes,
	});
	return imageUrn;
};

const publishWithPostsApi = async (
	content: string,
	imageUrl: string | null,
	accessToken: string,
	authorUrn: string,
): Promise<IPublishResult> => {
	const imageUrn = imageUrl ? await uploadPostImage(accessToken, authorUrn, imageUrl) : null;
	const body: Record<string, unknown> = {
		author: authorUrn,
		commentary: escapeLinkedInText(content),
		visibility: "PUBLIC",
		distribution: {
			feedDistribution: "MAIN_FEED",
			targetEntities: [],
			thirdPartyDistributionChannels: [],
		},
		lifecycleState: "PUBLISHED",
		isReshareDisabledByAuthor: false,
	};
	if (imageUrn) body.content = { media: { id: imageUrn } };
	const response = await fetchProvider(REST_POSTS_URL, {
		method: "POST",
		headers: restHeaders(accessToken),
		body: JSON.stringify(body),
	});
	const externalPostId = response.headers.get("x-restli-id") ?? "";
	if (!externalPostId) {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn did not return the new post id.",
			"provider-error",
		);
	}
	return {
		externalPostId,
		externalPostUrl: `https://www.linkedin.com/feed/update/${externalPostId}`,
	};
};

const uploadLegacyImage = async (
	accessToken: string,
	authorUrn: string,
	imageUrl: string,
): Promise<string> => {
	let imageRes: Response;
	try {
		imageRes = await fetch(imageUrl);
	} catch {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"Could not fetch the post image to publish to LinkedIn.",
			"provider-error",
		);
	}
	if (!imageRes.ok) {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"Could not fetch the post image to publish to LinkedIn.",
			"provider-error",
		);
	}
	const bytes = Buffer.from(await imageRes.arrayBuffer());
	const registered = await fetchProvider(REGISTER_UPLOAD_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
			[RESTLI_PROTOCOL_HEADER]: "2.0.0",
		},
		body: JSON.stringify({
			registerUploadRequest: {
				recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
				owner: authorUrn,
				serviceRelationships: [
					{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" },
				],
			},
		}),
	});
	const data = (await registered.json().catch(() => ({}))) as {
		value?: {
			asset?: string;
			uploadMechanism?: {
				"com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"?: { uploadUrl?: string };
			};
		};
	};
	const asset = data.value?.asset;
	const uploadUrl =
		data.value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"]
			?.uploadUrl;
	if (!asset || !uploadUrl) {
		throw new PublishError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn did not return an image upload target.",
			"provider-error",
		);
	}
	await fetchProvider(uploadUrl, {
		method: "POST",
		headers: { Authorization: `Bearer ${accessToken}` },
		body: bytes,
	});
	return asset;
};

const publishLegacy = async (
	content: string,
	imageUrl: string | null,
	accessToken: string,
	authorUrn: string,
): Promise<IPublishResult> => {
	const shareContent: Record<string, unknown> = {
		shareCommentary: { text: content },
		shareMediaCategory: imageUrl ? "IMAGE" : "NONE",
	};
	if (imageUrl) {
		const asset = await uploadLegacyImage(accessToken, authorUrn, imageUrl);
		shareContent.media = [{ status: "READY", media: asset }];
	}
	const response = await fetchProvider(UGC_POSTS_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
			[RESTLI_PROTOCOL_HEADER]: "2.0.0",
		},
		body: JSON.stringify({
			author: authorUrn,
			lifecycleState: "PUBLISHED",
			specificContent: { "com.linkedin.ugc.ShareContent": shareContent },
			visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC" },
		}),
	});
	const created = (await response.json().catch(() => ({}))) as { id?: string };
	const externalPostId = created.id ?? response.headers.get("x-restli-id") ?? "";
	return {
		externalPostId,
		externalPostUrl: externalPostId
			? `https://www.linkedin.com/feed/update/${externalPostId}`
			: undefined,
	};
};

const publish = async (
	content: string,
	imageUrl: string | null,
	connection: IPublisherConnection,
): Promise<IPublishResult> => {
	if (!connection.platformAccountId) {
		throw new PublishError(
			httpStatus.BAD_REQUEST,
			"Reconnect LinkedIn before publishing.",
			"no-account",
		);
	}
	const accessToken = decrypt(connection.accessToken);
	const authorUrn = `urn:li:person:${connection.platformAccountId}`;
	return config.linkedin_use_posts_api
		? publishWithPostsApi(content, imageUrl, accessToken, authorUrn)
		: publishLegacy(content, imageUrl, accessToken, authorUrn);
};

export const linkedinPublisher: SocialPublisher = { key: "linkedin", publish };
