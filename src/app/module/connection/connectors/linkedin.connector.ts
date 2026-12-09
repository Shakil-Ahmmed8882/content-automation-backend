import httpStatus from "http-status";
import config from "../../../config";
import { ConnectorError } from "../connection.interface";
import type { ICallbackResult, IVerifyResult, ISocialConnector } from "../connection.interface";
import { redactForLog } from "../connection.utils";

const AUTH_URL = "https://www.linkedin.com/oauth/v2/authorization";
const TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
const USERINFO_URL = "https://api.linkedin.com/v2/userinfo";
const requiredScopes = ["openid", "profile", "w_member_social"];
const SCOPE_SEPARATOR = /[\s,]+/;

type ProviderBody = { error?: string; error_description?: string; message?: string };

const parseBody = async <T>(response: Response): Promise<T> =>
	response.json().catch(() => ({})) as Promise<T>;

const buildAuthUrl = (state: string): string => {
	const params = new URLSearchParams({
		response_type: "code",
		client_id: config.linkedin_client_id ?? "",
		redirect_uri: config.linkedin_redirect_uri ?? "",
		state,
		scope: requiredScopes.join(" "),
	});
	return `${AUTH_URL}?${params.toString()}`;
};

const handleCallback = async (code: string): Promise<ICallbackResult> => {
	let tokenRes: Response;
	try {
		tokenRes = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: config.linkedin_redirect_uri ?? "",
				client_id: config.linkedin_client_id ?? "",
				client_secret: config.linkedin_client_secret ?? "",
			}),
		});
	} catch (error) {
		console.error("[connections] LinkedIn token endpoint network failure:", redactForLog(error));
		throw new ConnectorError(
			httpStatus.SERVICE_UNAVAILABLE,
			"LinkedIn is temporarily unavailable. Try again in a minute.",
			"provider-unavailable",
		);
	}

	if (!tokenRes.ok) {
		const body = await parseBody<ProviderBody>(tokenRes);
		const detail = redactForLog(body);
		console.error("[connections] LinkedIn token exchange failed:", detail);
		if (tokenRes.status === 429 || tokenRes.status >= 500) {
			throw new ConnectorError(
				httpStatus.SERVICE_UNAVAILABLE,
				"LinkedIn is temporarily unavailable. Try again in a minute.",
				"provider-unavailable",
				detail,
			);
		}
		if (body.error === "access_denied" || body.error?.startsWith("user_cancelled")) {
			throw new ConnectorError(
				httpStatus.BAD_REQUEST,
				"LinkedIn sign-in was cancelled.",
				"cancelled",
				detail,
			);
		}
		throw new ConnectorError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn could not finish sign-in. Check the redirect URL and try again.",
			"token-exchange-failed",
			detail,
		);
	}

	const token = await parseBody<{ access_token?: string; expires_in?: number; scope?: string }>(
		tokenRes,
	);
	if (!token.access_token) {
		throw new ConnectorError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn did not return an access token.",
			"token-exchange-failed",
		);
	}
	const grantedScopes = (token.scope ?? "").split(SCOPE_SEPARATOR).filter(Boolean);
	if (requiredScopes.some((scope) => !grantedScopes.includes(scope))) {
		throw new ConnectorError(
			httpStatus.FORBIDDEN,
			"You did not allow all the permissions needed to connect and publish on LinkedIn.",
			"permission-denied",
		);
	}

	let meRes: Response;
	try {
		meRes = await fetch(USERINFO_URL, {
			headers: { Authorization: `Bearer ${token.access_token}` },
		});
	} catch (error) {
		console.error("[connections] LinkedIn userinfo network failure:", redactForLog(error));
		throw new ConnectorError(
			httpStatus.SERVICE_UNAVAILABLE,
			"LinkedIn is temporarily unavailable. Try again in a minute.",
			"provider-unavailable",
		);
	}
	if (!meRes.ok) {
		const body = await parseBody<ProviderBody>(meRes);
		console.error("[connections] LinkedIn userinfo failed:", redactForLog(body));
		throw new ConnectorError(
			meRes.status >= 500 || meRes.status === 429
				? httpStatus.SERVICE_UNAVAILABLE
				: httpStatus.BAD_GATEWAY,
			"LinkedIn could not verify your member identity. Try connecting again.",
			meRes.status >= 500 || meRes.status === 429
				? "provider-unavailable"
				: "token-exchange-failed",
			redactForLog(body),
		);
	}
	const me = await parseBody<{ sub?: string; name?: string }>(meRes);
	if (!me.sub) {
		throw new ConnectorError(
			httpStatus.BAD_GATEWAY,
			"LinkedIn did not return a member identity.",
			"token-exchange-failed",
		);
	}

	return {
		kind: "connection",
		connection: {
			platformAccountId: me.sub,
			platformAccountName: me.name,
			accessToken: token.access_token,
			expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined,
			grantedScopes,
		},
	};
};

const verify = async (accessTokenPlain: string): Promise<IVerifyResult> => {
	try {
		const response = await fetch(USERINFO_URL, {
			headers: { Authorization: `Bearer ${accessTokenPlain}` },
		});
		if (response.status === 401) {
			return { ok: false, scopes: [], errorCode: "token-expired" };
		}
		if (!response.ok) {
			return {
				ok: false,
				scopes: [],
				errorCode: response.status >= 500 ? "provider-unavailable" : "failed",
			};
		}
		const me = await parseBody<{ sub?: string; name?: string }>(response);
		return {
			ok: Boolean(me.sub),
			scopes: requiredScopes,
			accountId: me.sub,
			accountName: me.name,
			errorCode: me.sub ? undefined : "failed",
		};
	} catch (error) {
		console.error("[connections] LinkedIn verification network failure:", redactForLog(error));
		return { ok: false, scopes: [], errorCode: "provider-unavailable" };
	}
};

export const linkedinConnector: ISocialConnector = {
	key: "linkedin",
	requiredScopes,
	buildAuthUrl,
	handleCallback,
	verify,
};
