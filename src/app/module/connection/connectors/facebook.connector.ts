import httpStatus from "http-status";
import config from "../../../config";
import { ConnectorError } from "../connection.interface";
import type {
	ICallbackResult,
	IFacebookPage,
	IVerifyResult,
	ISocialConnector,
} from "../connection.interface";
import { redactForLog } from "../connection.utils";

const requiredScopes = ["pages_show_list", "pages_manage_posts", "pages_read_engagement"];
const APP_AUTH_ERROR = /app.+(not authorized|role)|not authorized to use/i;
const apiBase = () => `https://graph.facebook.com/${config.facebook_api_version}`;
const dialogUrl = () => `https://www.facebook.com/${config.facebook_api_version}/dialog/oauth`;

type GraphErrorBody = {
	error?: { message?: string; type?: string; code?: number; error_subcode?: number };
};

const parseBody = async <T>(response: Response): Promise<T> =>
	response.json().catch(() => ({})) as Promise<T>;

const mapGraphError = (body: GraphErrorBody, fallback: string): ConnectorError => {
	const providerError = body.error;
	const code = providerError?.code;
	const message = providerError?.message ?? "";
	const detail = redactForLog(body);
	console.error("[connections] Facebook provider request failed:", detail);

	if (code === 190 || APP_AUTH_ERROR.test(message)) {
		return new ConnectorError(
			httpStatus.BAD_GATEWAY,
			"Facebook is not authorized for this account yet",
			"app-not-authorized",
			detail,
		);
	}
	if ([1, 2, 4, 17, 32, 613].includes(code ?? -1)) {
		return new ConnectorError(
			httpStatus.SERVICE_UNAVAILABLE,
			"Facebook is temporarily unavailable. Try again in a minute.",
			"provider-unavailable",
			detail,
		);
	}
	return new ConnectorError(httpStatus.BAD_GATEWAY, fallback, "token-exchange-failed", detail);
};

const providerRequest = async (url: string, fallback: string): Promise<Response> => {
	try {
		const response = await fetch(url);
		if (!response.ok) {
			const body = await parseBody<GraphErrorBody>(response);
			throw mapGraphError(body, fallback);
		}
		return response;
	} catch (error) {
		if (error instanceof ConnectorError) {
			throw error;
		}
		console.error("[connections] Facebook provider network failure:", redactForLog(error));
		throw new ConnectorError(
			httpStatus.SERVICE_UNAVAILABLE,
			"Facebook is temporarily unavailable. Try again in a minute.",
			"provider-unavailable",
		);
	}
};

const buildAuthUrl = (state: string, opts?: { reconnect?: boolean }): string => {
	const params = new URLSearchParams({
		client_id: config.facebook_app_id ?? "",
		redirect_uri: config.facebook_redirect_uri ?? "",
		state,
		scope: requiredScopes.join(","),
		response_type: "code",
	});
	if (opts?.reconnect) {
		params.set("auth_type", "rerequest");
	}
	return `${dialogUrl()}?${params.toString()}`;
};

const getDebugToken = async (token: string) => {
	const appToken = `${config.facebook_app_id ?? ""}|${config.facebook_app_secret ?? ""}`;
	const params = new URLSearchParams({ input_token: token, access_token: appToken });
	const response = await providerRequest(
		`${apiBase()}/debug_token?${params}`,
		"Facebook could not verify this Page token",
	);
	const body = await parseBody<{
		data?: {
			is_valid?: boolean;
			expires_at?: number;
			data_access_expires_at?: number;
			scopes?: string[];
			granular_scopes?: Array<{ scope?: string; target_ids?: string[] }>;
			error?: { code?: number; error_subcode?: number };
		};
	}>(response);
	return body.data ?? {};
};

const toDate = (value: number | undefined): Date | null =>
	value && value > 0 ? new Date(value * 1000) : null;

const exchangeAuthorizationCode = async (code: string): Promise<string> => {
	const shortParams = new URLSearchParams({
		client_id: config.facebook_app_id ?? "",
		redirect_uri: config.facebook_redirect_uri ?? "",
		client_secret: config.facebook_app_secret ?? "",
		code,
	});
	const shortRes = await providerRequest(
		`${apiBase()}/oauth/access_token?${shortParams}`,
		"Facebook could not finish sign-in. Try connecting again.",
	);
	const token = await parseBody<{ access_token?: string }>(shortRes);
	if (!token.access_token) {
		throw new ConnectorError(
			httpStatus.BAD_GATEWAY,
			"Facebook could not finish sign-in. Try connecting again.",
			"token-exchange-failed",
		);
	}
	return token.access_token;
};

const exchangeForLongLivedToken = async (shortToken: string) => {
	const longParams = new URLSearchParams({
		grant_type: "fb_exchange_token",
		client_id: config.facebook_app_id ?? "",
		client_secret: config.facebook_app_secret ?? "",
		fb_exchange_token: shortToken,
	});
	const longRes = await providerRequest(
		`${apiBase()}/oauth/access_token?${longParams}`,
		"Facebook could not prepare a long-lived connection. Try again.",
	);
	const token = await parseBody<{ access_token?: string; expires_in?: number }>(longRes);
	if (!token.access_token) {
		throw new ConnectorError(
			httpStatus.BAD_GATEWAY,
			"Facebook could not prepare a long-lived connection. Try again.",
			"token-exchange-failed",
		);
	}
	return { accessToken: token.access_token, expiresIn: token.expires_in };
};

const readGrantedScopes = async (accessToken: string): Promise<string[]> => {
	const permissionsUrl = new URL(`${apiBase()}/me/permissions`);
	permissionsUrl.searchParams.set("access_token", accessToken);
	const permissionsRes = await providerRequest(
		permissionsUrl.toString(),
		"Facebook could not verify the permissions for this connection.",
	);
	const permissions = await parseBody<{ data?: Array<{ permission: string; status: string }> }>(
		permissionsRes,
	);
	return (permissions.data ?? [])
		.filter((permission) => permission.status === "granted")
		.map((permission) => permission.permission);
};

const readFacebookUserId = async (accessToken: string): Promise<string | undefined> => {
	const params = new URLSearchParams({ fields: "id", access_token: accessToken });
	const response = await providerRequest(
		`${apiBase()}/me?${params}`,
		"Facebook could not verify this account.",
	);
	const body = await parseBody<{ id?: string }>(response);
	return body.id;
};

type GraphPage = {
	id: string;
	name: string;
	access_token: string;
	category?: string;
	tasks?: string[];
};

const hasPublishTask = (page: GraphPage) =>
	!page.tasks || page.tasks.some((task) => task === "CREATE_CONTENT" || task === "MANAGE");

const toPageConnection = async (page: GraphPage): Promise<IFacebookPage> => {
	const debug = await getDebugToken(page.access_token);
	return {
		id: page.id,
		name: page.name,
		accessToken: page.access_token,
		category: page.category,
		expiresAt: toDate(debug.expires_at),
		metadata: {
			dataAccessExpiresAt: toDate(debug.data_access_expires_at)?.toISOString() ?? null,
		},
	};
};

const getNextPageUrl = (candidate: string | undefined): string | null => {
	if (!candidate) return null;
	const parsed = new URL(candidate);
	return parsed.hostname === "graph.facebook.com" && parsed.protocol === "https:"
		? candidate
		: null;
};

const getPageConnections = async (rows: GraphPage[]): Promise<IFacebookPage[]> => {
	const pages: IFacebookPage[] = [];
	// One Page may include up to 100 results; avoid bursting debug_token requests.
	for (const page of rows) {
		if (!hasPublishTask(page)) continue;
		// biome-ignore lint/performance/noAwaitInLoops: Verify Page tokens sequentially to respect provider rate limits.
		pages.push(await toPageConnection(page));
	}
	return pages;
};

const listManagedPages = async (accessToken: string): Promise<IFacebookPage[]> => {
	const pages: IFacebookPage[] = [];
	let nextUrl: string | null = `${apiBase()}/me/accounts?${new URLSearchParams({
		fields: "id,name,access_token,category,tasks",
		limit: "100",
		access_token: accessToken,
	})}`;
	// Graph pagination is cursor-based, so each next URL is known only after the prior response.
	while (nextUrl) {
		// biome-ignore lint/performance/noAwaitInLoops: Fetch each cursor only after reading the preceding page.
		const response = await providerRequest(
			nextUrl,
			"Facebook could not load the Pages you manage.",
		);
		const body = await parseBody<{
			data?: GraphPage[];
			paging?: { next?: string };
		}>(response);
		pages.push(...(await getPageConnections(body.data ?? [])));
		nextUrl = getNextPageUrl(body.paging?.next);
	}
	return pages;
};

const handleCallback = async (code: string): Promise<ICallbackResult> => {
	const shortToken = await exchangeAuthorizationCode(code);
	const longToken = await exchangeForLongLivedToken(shortToken);
	const grantedScopes = await readGrantedScopes(longToken.accessToken);
	if (requiredScopes.some((scope) => !grantedScopes.includes(scope))) {
		throw new ConnectorError(
			httpStatus.FORBIDDEN,
			"You did not allow all the permissions needed to publish to a Facebook Page.",
			"permission-denied",
		);
	}
	const facebookUserId = await readFacebookUserId(longToken.accessToken);

	const pages = await listManagedPages(longToken.accessToken);

	if (pages.length === 0) {
		return { kind: "no-pages" };
	}
	return {
		kind: "select-page",
		userToken: longToken.accessToken,
		userTokenExpiresAt: longToken.expiresIn
			? new Date(Date.now() + longToken.expiresIn * 1000)
			: undefined,
		facebookUserId,
		pages,
		grantedScopes,
	};
};

const verify = async (
	accessTokenPlain: string,
	ctx: { accountId?: string },
): Promise<IVerifyResult> => {
	const data = await getDebugToken(accessTokenPlain);
	const scopes = data.scopes ?? [];
	const granular = data.granular_scopes?.find((scope) => scope.scope === "pages_manage_posts");
	const targetOk =
		!ctx.accountId || !granular?.target_ids || granular.target_ids.includes(ctx.accountId);
	if (!data.is_valid) {
		const subcode = data.error?.error_subcode;
		let errorCode: IVerifyResult["errorCode"] = "failed";
		if ([463, 467].includes(subcode ?? -1)) {
			errorCode = "token-expired";
		} else if ([458, 460].includes(subcode ?? -1)) {
			errorCode = "token-revoked";
		}
		return {
			ok: false,
			scopes,
			expiresAt: toDate(data.expires_at),
			errorCode,
		};
	}
	if (requiredScopes.some((scope) => !scopes.includes(scope)) || !targetOk) {
		return {
			ok: false,
			scopes,
			expiresAt: toDate(data.expires_at),
			errorCode: "permission-denied",
		};
	}
	return { ok: true, scopes, expiresAt: toDate(data.expires_at) };
};

export const facebookConnector: ISocialConnector = {
	key: "facebook",
	requiredScopes,
	buildAuthUrl,
	handleCallback,
	verify,
};
