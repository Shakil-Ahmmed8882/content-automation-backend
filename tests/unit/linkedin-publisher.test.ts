import { afterEach, describe, expect, it, vi } from "vitest";
import config from "../../src/app/config";
import { encrypt } from "../../src/app/lib/crypto";
import {
	escapeLinkedInText,
	linkedinPublisher,
} from "../../src/app/module/execution/publishers/linkedin.publisher";

const connection = {
	accessToken: encrypt("test-linkedin-token"),
	platformAccountId: "member-123",
	platformAccountName: "Test Member",
};

describe("LinkedIn Posts API publisher", () => {
	const originalPostsApiSetting = config.linkedin_use_posts_api;

	afterEach(() => {
		config.linkedin_use_posts_api = originalPostsApiSetting;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("escapes reserved commentary characters", () => {
		expect(escapeLinkedInText("hello | {world} @you [there] #tag \\ * _ ~")).toBe(
			"hello \\| \\{world\\} \\@you \\[there\\] \\#tag \\\\ \\* \\_ \\~",
		);
	});

	it("sends text posts through /rest/posts with version headers and a member author", async () => {
		config.linkedin_use_posts_api = true;
		const fetchMock = vi.fn(
			async () =>
				new Response(null, {
					status: 201,
					headers: { "x-restli-id": "urn:li:share:created" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const result = await linkedinPublisher.publish("A | post", null, connection);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		const headers = init.headers as Record<string, string>;
		expect(url).toBe("https://api.linkedin.com/rest/posts");
		expect(headers.Authorization).toBe("Bearer test-linkedin-token");
		expect(headers["Linkedin-Version"]).toBe("202611");
		expect(headers["X-Restli-Protocol-Version"]).toBe("2.0.0");
		expect(body.author).toBe("urn:li:person:member-123");
		expect(body.commentary).toBe("A \\| post");
		expect(result.externalPostId).toBe("urn:li:share:created");
		expect(result.externalPostUrl).toContain("/feed/update/urn:li:share:created");
	});

	it("initializes, uploads, and attaches an image in order", async () => {
		config.linkedin_use_posts_api = true;
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (url === "https://images.example/post.png") {
				return new Response("fake-image", {
					status: 200,
					headers: { "content-type": "image/png" },
				});
			}
			if (url.endsWith("/rest/images?action=initializeUpload")) {
				return new Response(
					JSON.stringify({
						value: { uploadUrl: "https://upload.example/image", image: "urn:li:image:42" },
					}),
					{ status: 200 },
				);
			}
			if (url === "https://upload.example/image") {
				return new Response(null, { status: 200 });
			}
			return new Response(null, {
				status: 201,
				headers: { "x-restli-id": "urn:li:share:image-post" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		await linkedinPublisher.publish("Image post", "https://images.example/post.png", connection);

		expect(calls.map((call) => call.url)).toEqual([
			"https://images.example/post.png",
			"https://api.linkedin.com/rest/images?action=initializeUpload",
			"https://upload.example/image",
			"https://api.linkedin.com/rest/posts",
		]);
		expect(calls[1]?.init?.method).toBe("POST");
		expect(calls[2]?.init?.method).toBe("PUT");
		const postBody = JSON.parse(String(calls[3]?.init?.body)) as {
			content: { media: { id: string } };
		};
		expect(postBody.content.media.id).toBe("urn:li:image:42");
		expect((calls[1]?.init?.headers as Record<string, string>)?.["Linkedin-Version"]).toBe(
			"202611",
		);
	});

	it("maps a rate limit response to a retryable publish error", async () => {
		config.linkedin_use_posts_api = true;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}", { status: 429 })),
		);
		await expect(linkedinPublisher.publish("Please retry", null, connection)).rejects.toMatchObject(
			{
				errorCode: "rate-limited",
				statusCode: 429,
			},
		);
	});
});
