/** The resolved credential + identity a connector produces from an OAuth code,
 * ready to be encrypted and stored as a SocialConnection. */
export interface IConnectorConnection {
	platformAccountId?: string;
	platformAccountName?: string;
	accountType?: "PROFILE" | "PAGE" | "ORGANIZATION";
	accessToken: string;
	refreshToken?: string;
	expiresAt?: Date;
	metadata?: Record<string, unknown>;
	grantedScopes?: string[];
}

/** A Facebook Page the user administers (from /me/accounts). `accessToken` is
 * the Page token we store if this Page is selected — never returned to a client. */
export interface IFacebookPage {
	id: string;
	name: string;
	accessToken: string;
	category?: string;
	expiresAt?: Date | null;
	metadata?: Record<string, unknown>;
}

/**
 * A connector's callback outcome. Single-step providers (LinkedIn) resolve
 * straight to a `connection`; two-step providers (Facebook) return the Pages to
 * choose from plus the transient user token held while the user selects
 * (design D4).
 */
export type ICallbackResult =
	| { kind: "connection"; connection: IConnectorConnection }
	| {
			kind: "select-page";
			userToken: string;
			userTokenExpiresAt?: Date;
			facebookUserId?: string;
			pages: IFacebookPage[];
			grantedScopes?: string[];
	  }
	| { kind: "no-pages" };

export interface IVerifyResult {
	ok: boolean;
	scopes: string[];
	expiresAt?: Date | null;
	accountId?: string;
	accountName?: string;
	errorCode?: ConnectionErrorCode | "token-expired" | "token-revoked";
}

/**
 * A per-provider OAuth strategy keyed on `platform.key` (design D1). The
 * connect/callback service shell is generic and dispatches to one of these; a
 * new provider is a new connector registered in the registry, no shell change.
 */
export interface ISocialConnector {
	key: string;
	requiredScopes: string[];
	/** Build the provider's OAuth authorization URL for this anti-forgery state. */
	buildAuthUrl(state: string, opts?: { reconnect?: boolean }): string;
	/** Exchange the authorization code for a connection (or Pages to choose from). */
	handleCallback(code: string): Promise<ICallbackResult>;
	/** Verifies current authorization without returning a provider credential. */
	verify(accessTokenPlain: string, ctx: { accountId?: string }): Promise<IVerifyResult>;
}

/** The only failure codes the frontend `/connections` page understands in `?error=`.
 * Fixed vocabulary on purpose: provider messages/ids never reach a URL. */
export type OAuthRedirectErrorCode = ConnectionErrorCode;

/** Why the service rejected a callback in a way the redirect branch must tell
 * apart from a generic failure (see `OAuthCallbackError`). */
export type OAuthCallbackFailureReason = "invalid-state" | "missing-code";

/** The result of a callback that arrived as a browser navigation, before it is
 * turned into a redirect to the frontend `/connections` page. */
export type OAuthRedirectOutcome =
	| {
			kind: "connected";
			platformKey: string;
			connectionId?: string;
			returnTo?: "connections" | "composer";
	  }
	| { kind: "select-page"; returnTo?: "connections" | "composer" }
	| { kind: "no-pages"; returnTo?: "connections" | "composer" }
	| { kind: "error"; code: OAuthRedirectErrorCode; returnTo?: "connections" | "composer" };

/** What we stash in Redis (JSON) tying an OAuth `state` to the initiating user. */
export interface IOAuthStatePayload {
	userId: string;
	platformKey: string;
	connectionId?: string;
	returnTo?: "connections" | "composer";
}

/** The transient Facebook Page-selection stash (Redis), keyed by userId. The
 * user token and Page tokens are encrypted even here — they're real secrets. */
export interface IFacebookPageSelection {
	userTokenEncrypted: string;
	userTokenExpiresAt?: string;
	facebookUserId?: string;
	grantedScopes: string[];
	pages: Array<{
		id: string;
		name: string;
		category?: string;
		expiresAt?: string | null;
		metadata?: Record<string, unknown>;
		accessTokenEncrypted: string;
	}>;
}
import { AppError } from "../../utils/appError";

export type ConnectionErrorCode =
	| "cancelled"
	| "invalid-state"
	| "permission-denied"
	| "no-pages"
	| "app-not-authorized"
	| "provider-unavailable"
	| "token-exchange-failed"
	| "account-in-use"
	| "failed";

/** Safe, closed-vocabulary connector failure. Provider bodies stay server-side. */
export class ConnectorError extends AppError {
	readonly #code: ConnectionErrorCode;
	readonly #logDetail: unknown;

	constructor(statusCode: number, message: string, code: ConnectionErrorCode, logDetail?: unknown) {
		super(statusCode, message);
		this.#code = code;
		this.#logDetail = logDetail;
	}

	get code(): ConnectionErrorCode {
		return this.#code;
	}

	get logDetail(): unknown {
		return this.#logDetail;
	}
}
