import type { NextFunction, Request, Response } from "express";
import { describe, expect, it } from "vitest";
import { globalErrorHandler } from "../../src/app/middleware/globalErrorHandler";
import { ConnectionPublishError } from "../../src/app/module/connection/connection.status";

const makeResponse = () => {
	let statusCode = 0;
	let body: Record<string, unknown> | undefined;
	const response = {
		status(code: number) {
			statusCode = code;
			return this;
		},
		json(value: Record<string, unknown>) {
			body = value;
			return this;
		},
	} as unknown as Response;
	return { response, getStatus: () => statusCode, getBody: () => body };
};

describe("global error response redaction", () => {
	it("does not echo unknown exception messages or stacks", () => {
		const secret = "oauth-code-sensitive-value";
		const capture = makeResponse();
		globalErrorHandler(
			new Error(`Provider returned ${secret}`),
			{} as Request,
			capture.response,
			(() => undefined) as NextFunction,
		);
		const body = capture.getBody();
		expect(capture.getStatus()).toBe(500);
		expect(body?.message).toBe("Internal Server Error");
		expect(JSON.stringify(body)).not.toContain(secret);
		expect(body).not.toHaveProperty("stack");
		expect(body).not.toHaveProperty("error");
	});

	it("retains the typed publish code and platform without exposing internals", () => {
		const capture = makeResponse();
		globalErrorHandler(
			new ConnectionPublishError("facebook", "CONNECTION_EXPIRED"),
			{} as Request,
			capture.response,
			(() => undefined) as NextFunction,
		);
		expect(capture.getStatus()).toBe(400);
		expect(capture.getBody()).toMatchObject({
			code: "CONNECTION_EXPIRED",
			platformKey: "facebook",
		});
	});
});
