import { afterEach, describe, expect, it, vi } from "vitest";
import { facebookConnector } from "../../src/app/module/connection/connectors/facebook.connector";

describe("Facebook connector logging", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("redacts provider credentials and never logs the OAuth code", async () => {
		const output: string[] = [];
		vi.spyOn(console, "error").mockImplementation((...parts) => {
			output.push(parts.map(String).join(" "));
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							error: {
								message: "provider rejected oauth-code-secret-value-12345678901234567890",
								code: 190,
								access_token: "provider-access-token-secret-value-12345678901234567890",
							},
						}),
						{ status: 400 },
					),
			),
		);

		await expect(
			facebookConnector.handleCallback("oauth-code-secret-value-1234567890"),
		).rejects.toMatchObject({
			code: "app-not-authorized",
		});
		const logs = output.join("\n");
		expect(logs).not.toContain("oauth-code-secret-value");
		expect(logs).not.toContain("provider-access-token-secret-value");
	});
});
