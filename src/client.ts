/**
 * A minimal first-party GitHub REST client over global `fetch` (Node >= 22).
 *
 * It does exactly what the adapter needs and no more: auth, GitHub's media type
 * and a pinned API version, JSON in and out, Link-header parsing, typed errors,
 * rate-limit headers on every response, and a small retry policy. It replaced
 * the `octokit` dependency, so the retry policy keeps the two behaviours of
 * Octokit's defaults that a caller would notice losing (see `request`).
 */

import { GitError } from "@particle-academy/fancy-git";
import type { GitErrorCode } from "@particle-academy/fancy-git";

/** The REST API version every request pins. */
export const GITHUB_API_VERSION = "2022-11-28";

const DEFAULT_BASE_URL = "https://api.github.com";
const USER_AGENT = "@particle-academy/fancy-git-github";
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "PATCH", "DELETE"]);
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RateLimit {
  limit?: number;
  remaining?: number;
  used?: number;
  resetAt?: Date;
  resource?: string;
}

export interface GitHubResponse<T> {
  status: number;
  data: T;
  headers: Headers;
  /** Relations from the `Link` header, e.g. `links.next`. */
  links: Record<string, string>;
  rateLimit: RateLimit;
  requestId?: string;
}

export interface GitHubClientOptions {
  token?: string;
  /** `https://api.github.com` by default; Enterprise is `https://<host>/api/v3`. Must be https. */
  baseUrl?: string;
  /** Defaults to global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Retries for an idempotent request that hit a 5xx or a network failure. Default 3. */
  retries?: number;
  /** Longest rate-limit wait, in seconds, that is waited out rather than thrown. Default 60. */
  maxRetryAfter?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

/**
 * The fancy-git contract code for a GitHub HTTP status, the same table the
 * GitLab and Bitbucket adapters use. A rate limit is `rate_limited` whatever
 * its status (GitHub sends a spent primary quota as a 403).
 */
export function errorCodeFor(status: number, rateLimited = false): GitErrorCode {
  if (rateLimited || status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 405) return "unsupported";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "invalid_argument";
  return "unknown";
}

/**
 * A failed GitHub request. It is a fancy-git `GitError`, so `code` carries the
 * contract code (`auth`, `not_found`, `rate_limited`, ...) and `exitCode` the
 * HTTP status, and a caller can catch every adapter's failures the same way.
 */
export class GitHubApiError extends GitError {
  readonly status: number;
  readonly method: string;
  readonly url: string;
  /** GitHub's own `message`, unadorned. */
  readonly githubMessage?: string;
  readonly documentationUrl?: string;
  readonly errors?: unknown[];
  readonly requestId?: string;
  readonly rateLimit: RateLimit;

  constructor(init: {
    status: number;
    method: string;
    url: string;
    githubMessage?: string;
    documentationUrl?: string;
    errors?: unknown[];
    requestId?: string;
    rateLimit?: RateLimit;
    cause?: unknown;
    /** For a network failure (status 0): why, already scrubbed of any credential. */
    reason?: string;
  }, rateLimited = false) {
    const what = init.githubMessage ?? (init.status === 0 ? `network error${init.reason ? `: ${init.reason}` : ""}` : `HTTP ${init.status}`);
    super(
      errorCodeFor(init.status, rateLimited),
      `GitHub API ${init.status} ${init.method} ${init.url}: ${what}${init.requestId ? ` (request ${init.requestId})` : ""}`,
      init.status === 0 ? undefined : init.status,
    );
    if (init.cause !== undefined) Object.defineProperty(this, "cause", { value: init.cause, enumerable: false, writable: true, configurable: true });
    this.name = "GitHubApiError";
    this.status = init.status;
    this.method = init.method;
    this.url = init.url;
    this.githubMessage = init.githubMessage;
    this.documentationUrl = init.documentationUrl;
    this.errors = init.errors;
    this.requestId = init.requestId;
    this.rateLimit = init.rateLimit ?? {};
  }
}

export class GitHubRateLimitError extends GitHubApiError {
  /** Seconds until a retry may succeed, when GitHub said or the reset implies it. */
  readonly retryAfter?: number;

  constructor(init: ConstructorParameters<typeof GitHubApiError>[0] & { retryAfter?: number }) {
    super(init, true);
    this.name = "GitHubRateLimitError";
    this.retryAfter = init.retryAfter;
  }
}

/**
 * Longest `Link` header parsed. GitHub's are a few hundred bytes. A longer one
 * is refused with a `GitError`, so a hostile or broken server cannot make the
 * client do unbounded work: refused, not ignored, because ignoring it ends a
 * paginated walk early with a list that reads as complete.
 */
export const MAX_LINK_HEADER_LENGTH = 8 * 1024;

/**
 * Parse an RFC 8288 `Link` header into `{ rel: url }`.
 *
 * Linear by construction: indexOf / slice / split only, no backtracking regex.
 * The header comes from whatever server `baseUrl` points at, so it is
 * untrusted input (CodeQL js/polynomial-redos flagged the regex this replaced).
 */
export function parseLinkHeader(header: string | null | undefined): Record<string, string> {
  const links: Record<string, string> = {};
  if (!header) return links;
  if (header.length > MAX_LINK_HEADER_LENGTH) {
    throw new GitError("unknown", `GitHub sent a pagination Link header longer than ${MAX_LINK_HEADER_LENGTH} characters. It was not parsed, and the page was not returned, because the list may be incomplete.`);
  }
  for (const part of header.split(",")) {
    const open = part.indexOf("<");
    if (open === -1) continue;
    const close = part.indexOf(">", open + 1);
    if (close <= open + 1) continue;
    const url = part.slice(open + 1, close);
    for (const param of part.slice(close + 1).split(";")) {
      const eq = param.indexOf("=");
      if (eq === -1 || param.slice(0, eq).trim().toLowerCase() !== "rel") continue;
      const value = param.slice(eq + 1).trim();
      const end = value.indexOf('"', 1);
      if (value[0] !== '"' || end <= 1) break;
      for (const rel of value.slice(1, end).split(/\s+/)) {
        if (rel) links[rel] = url;
      }
      break;
    }
  }
  return links;
}

function invalid(message: string): GitError {
  return new GitError("invalid_argument", message);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return value.slice(0, end);
}

/**
 * Remove this exact token from text, whatever its shape: a server, or a proxy
 * in front of it, can echo the credential back. A token under 8 characters is
 * left alone rather than mangle unrelated text.
 */
function scrub(text: string, token: string | undefined): string {
  return token && token.length >= 8 ? text.split(token).join("[REDACTED]") : text;
}

/** `scrub` over every string in a decoded JSON value. */
function scrubDeep(value: unknown, token: string | undefined): unknown {
  if (typeof value === "string") return scrub(value, token);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key, token), scrubDeep(item, token)]));
  }
  return value;
}

/** Why a fetch failed, from the error and its cause, as text only: no object that holds the request survives. */
function failureReason(error: unknown): string {
  const e = error as { name?: unknown; message?: unknown; cause?: { message?: unknown } } | null;
  const parts = [e?.message, e?.cause?.message].filter((part): part is string => typeof part === "string" && part !== "");
  return parts.length > 0 ? parts.join(": ") : typeof e?.name === "string" ? e.name : String(error);
}

function intHeader(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  if (value === null || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function rateLimitFrom(headers: Headers): RateLimit {
  const reset = intHeader(headers, "x-ratelimit-reset");
  const resource = headers.get("x-ratelimit-resource") ?? undefined;
  const limit: RateLimit = {
    limit: intHeader(headers, "x-ratelimit-limit"),
    remaining: intHeader(headers, "x-ratelimit-remaining"),
    used: intHeader(headers, "x-ratelimit-used"),
    resetAt: reset === undefined ? undefined : new Date(reset * 1000),
    resource,
  };
  return Object.fromEntries(Object.entries(limit).filter(([, v]) => v !== undefined)) as RateLimit;
}

/**
 * One URL-encoded path segment. Refused with `invalid_argument` when it is a
 * number that is not a non-negative integer, or a string that is empty, holds
 * whitespace or a control character, or has a `.` or `..` component:
 * `encodeURIComponent("..")` is still `..`, so such a value would move the
 * request to another endpoint carrying the same token, and a server that
 * decodes `%2F` would do the same with `a/../b`. Git allows none of these in a
 * ref name; a ref with a slash (`feature/x`) is fine.
 */
export function segment(value: string | number): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new GitError("invalid_argument", "Refusing a number that is not a non-negative integer as a GitHub API path segment. Nothing was sent.");
    }
    return String(value);
  }
  if (typeof value !== "string" || value === "" || /[\x00-\x20\x7F]/.test(value) || value.split("/").some((part) => part === "." || part === "..")) {
    throw new GitError("invalid_argument", 'Refusing an empty value, or one with whitespace, a control character or a "." or ".." component, as a GitHub API path segment: it would change which endpoint the request reaches. Nothing was sent.');
  }
  return encodeURIComponent(value);
}

/**
 * Build a path with every interpolated value checked and URL-encoded by
 * `segment`, so an owner, repo or ref can never change the shape of the path
 * (`feature/x` becomes `feature%2Fx`, and `..` is refused).
 */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  return strings.reduce((out, s, i) => out + s + (i < values.length ? segment(values[i]!) : ""), "");
}

/** Checked on the DECODED path, so `%2e%2e` and `..%2F..` are caught too. A query may hold anything. */
function hasDotSegment(route: string): boolean {
  const decoded = route.split(/[?#]/, 1)[0]!.replace(/%2e/gi, ".").replace(/%2f/gi, "/");
  return decoded.split("/").some((part) => part === "." || part === "..");
}

export class GitHubClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly retries: number;
  private readonly maxRetryAfter: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: GitHubClientOptions = {}) {
    this.baseUrl = GitHubClient.normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.token = options.token;
    this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.retries = options.retries ?? 3;
    this.maxRetryAfter = options.maxRetryAfter ?? 60;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Validate a base URL and return its canonical form: https, a lower-case
   * host, an optional port and path, and no trailing slash.
   *
   * The URL is deliberately NOT echoed in the error, because a rejected URL may
   * be one carrying a password.
   */
  static normalizeBaseUrl(url: string): string {
    // Control characters, whitespace and backslashes first: parsers disagree
    // about all three, and a URL two parsers read differently is how a request
    // reaches a host other than the one that was checked.
    if (typeof url !== "string" || url === "" || /[\x00-\x20\x7F\\]/.test(url)) {
      throw invalid("The GitHub base URL is empty or contains whitespace, control characters or a backslash.");
    }

    const separator = url.indexOf("://");
    if (separator < 1) {
      throw invalid("The GitHub base URL must be an absolute https URL, such as https://github.example.com/api/v3.");
    }
    if (url.slice(0, separator).toLowerCase() !== "https") {
      throw invalid("The GitHub base URL must use https. Over plain http the access token is readable by anything on the network path.");
    }
    if (url.includes("?") || url.includes("#")) {
      throw invalid("The GitHub base URL must not contain a query string or fragment.");
    }

    const rest = url.slice(separator + 3);
    const slash = rest.indexOf("/");
    const authority = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
    if (authority.includes("@")) {
      throw invalid("The GitHub base URL must not contain credentials. Pass the token as the token option.");
    }

    const match = /^(\[[^\]]*\]|[^:]*)(?::([0-9]{1,5}))?$/.exec(authority);
    const host = match?.[1] ?? "";
    const port = match?.[2] === undefined ? undefined : Number(match[2]);
    const isHostname = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/.test(host);
    const isIpv6 = /^\[[0-9a-f:.]+\]$/.test(host) && URL.canParse(`https://${host}`);
    if ((!isHostname && !isIpv6) || (port !== undefined && (port < 1 || port > 65535))) {
      throw invalid("The GitHub base URL does not have a valid host name and port.");
    }

    // Plain segments only: no percent-encoding, no empty or dot segments.
    const path = trimTrailingSlashes(slash === -1 ? "" : rest.slice(slash + 1));
    if (path !== "" && path.split("/").some((part) => !/^[A-Za-z0-9._~-]+$/.test(part) || /^\.+$/.test(part))) {
      throw invalid("The GitHub base URL path may only be made of plain segments, such as /api/v3.");
    }

    return `https://${authority}${path === "" ? "" : `/${path}`}`;
  }

  /**
   * Send one request.
   *
   * Retry policy, kept from Octokit's defaults where a caller would notice:
   * - a rate limit (429, or 403 with no quota left / a Retry-After / a
   *   secondary-limit message) is retried ONCE when the wait is at most
   *   `maxRetryAfter` seconds, otherwise thrown as `GitHubRateLimitError`;
   * - a 5xx or network failure is retried up to `retries` times with backoff,
   *   but only for idempotent methods. A POST is never replayed, because a
   *   gateway error can arrive after GitHub already created the thing.
   */
  async request<T = unknown>(method: HttpMethod, route: string, options: RequestOptions = {}): Promise<GitHubResponse<T>> {
    // Visible ASCII only. A stray newline is a header injection, and fetch's
    // own header check would quote the whole value, token included.
    if (this.token && !/^[\x21-\x7E]+$/.test(this.token)) {
      throw new GitError("invalid_argument", "The GitHub token contains whitespace, control or non-ASCII characters, which no GitHub token does. Nothing was sent.");
    }
    const url = this.resolve(route);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": USER_AGENT,
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      body = JSON.stringify(options.body);
    }

    const idempotent = IDEMPOTENT.has(method);
    let serverRetries = 0;
    let rateLimitRetried = false;
    let target = url.toString();
    let redirects = 0;

    for (;;) {
      let response: Response;
      try {
        // Redirects are handled below, never by fetch: an injected fetch is
        // not bound to strip Authorization on a cross-origin hop.
        response = await this.fetchImpl(target, { method, headers, body, redirect: "manual" });
      } catch (error) {
        if (idempotent && serverRetries < this.retries) {
          await this.sleep(this.backoff(serverRetries++));
          continue;
        }
        // Text only, scrubbed, and no `cause`: the fetch error (and whatever
        // it chains) can quote the Authorization header, and a logger that
        // prints causes would print the token.
        throw new GitHubApiError({ status: 0, method, url: url.toString(), reason: scrub(failureReason(error), this.token) });
      }

      if ((response.status >= 300 && response.status < 400 && response.status !== 304) || response.type === "opaqueredirect") {
        await response.body?.cancel().catch(() => undefined);
        target = this.redirectTarget(method, url.toString(), target, response);
        if (++redirects > MAX_REDIRECTS) {
          throw new GitError("unknown", `GitHub API ${response.status} ${method} ${url.toString()}: too many redirects.`, response.status);
        }
        continue;
      }

      const rateLimit = rateLimitFrom(response.headers);
      const requestId = response.headers.get("x-github-request-id") ?? undefined;
      const data = await this.parse(response);

      if (response.ok) {
        return { status: response.status, data: data as T, headers: response.headers, links: parseLinkHeader(response.headers.get("link")), rateLimit, requestId };
      }

      // Everything the server said is scrubbed of the token before it goes
      // anywhere near an error: a server can echo the credential back.
      const scrubbed = scrubDeep(data, this.token);
      const payload = (scrubbed && typeof scrubbed === "object" ? scrubbed : {}) as { message?: string; documentation_url?: string; errors?: unknown[] };
      const init = {
        status: response.status,
        method,
        url: url.toString(),
        githubMessage: payload.message ?? (typeof scrubbed === "string" && scrubbed ? scrubbed : undefined),
        documentationUrl: payload.documentation_url,
        errors: payload.errors,
        requestId,
        rateLimit,
      };

      const retryAfter = this.rateLimitWait(response, rateLimit, payload.message);
      if (retryAfter !== null) {
        if (!rateLimitRetried && retryAfter !== undefined && retryAfter <= this.maxRetryAfter) {
          rateLimitRetried = true;
          await this.sleep(this.clampSeconds(retryAfter) * 1000);
          continue;
        }
        throw new GitHubRateLimitError({ ...init, retryAfter });
      }

      if (idempotent && RETRYABLE_STATUS.has(response.status) && serverRetries < this.retries) {
        const hinted = intHeader(response.headers, "retry-after");
        await this.sleep(hinted !== undefined ? this.clampSeconds(hinted) * 1000 : this.backoff(serverRetries));
        serverRetries++;
        continue;
      }

      throw new GitHubApiError(init);
    }
  }

  /**
   * The URL of a route under the base URL, which is the only place the token
   * goes. The two are joined as text, so without this a route of
   * `@evil.example/x` or `.evil.example/x` would change the host, and one with a
   * dot segment would leave `/api/v3`. The route is not echoed.
   */
  private resolve(route: string): URL {
    const base = new URL(this.baseUrl);
    const root = base.pathname === "/" ? "/" : `${base.pathname}/`;
    const plain = typeof route === "string" && route.startsWith("/") && !route.startsWith("//") && !/[\s\x00-\x20\x7F-\x9F\\]/.test(route) && !hasDotSegment(route);
    const url = plain ? new URL(this.baseUrl + route) : undefined;
    if (!url || url.origin !== base.origin || !url.pathname.startsWith(root)) {
      throw invalid('Refusing this GitHub API route: it must start with a single "/" and stay under the base URL, with no backslash, whitespace, control character or "." or ".." segment. Nothing was sent.');
    }
    return url;
  }

  get<T = unknown>(route: string, query?: RequestOptions["query"]): Promise<GitHubResponse<T>> {
    return this.request<T>("GET", route, { query });
  }

  post<T = unknown>(route: string, body: unknown): Promise<GitHubResponse<T>> {
    return this.request<T>("POST", route, { body });
  }

  patch<T = unknown>(route: string, body: unknown): Promise<GitHubResponse<T>> {
    return this.request<T>("PATCH", route, { body });
  }

  /**
   * Where a redirect may be followed: only a GET, only a real redirect status,
   * and only to the same origin (scheme, host and port) as the base URL, so
   * the token never goes anywhere else. GitHub's own redirects (a renamed or
   * transferred repository) are all of that kind. Anything else is refused.
   */
  private redirectTarget(method: HttpMethod, url: string, current: string, response: Response): string {
    const location = response.headers.get("location") ?? "";
    let next: URL | undefined;
    if (location !== "" && !/[\x00-\x20\x7F\\]/.test(location)) {
      try {
        next = new URL(location, current);
      } catch {
        next = undefined;
      }
    }
    const sameOrigin = next !== undefined && next.username === "" && next.password === "" && next.origin === new URL(this.baseUrl).origin;
    if (method !== "GET" || !REDIRECT_STATUS.has(response.status) || !sameOrigin) {
      const described = response.status ? `${response.status}` : "redirect";
      throw new GitError("unknown", `GitHub API ${described} ${method} ${url}: a redirect this adapter does not follow. Only a GET to the same origin is followed, so the token stays with the base URL.`, response.status || undefined);
    }
    return next!.toString();
  }

  /**
   * A server-supplied wait, held to 0..maxRetryAfter seconds (60 by default,
   * as in the PHP twin). Unclamped, a huge `Retry-After` on a 5xx stalled the
   * retry for as long as the server asked, past what `setTimeout` can even
   * represent, and a negative one was passed straight through.
   */
  private clampSeconds(seconds: number): number {
    return Math.max(0, Math.min(seconds, this.maxRetryAfter));
  }

  private backoff(attempt: number): number {
    return 500 * 2 ** attempt;
  }

  private async parse(response: Response): Promise<unknown> {
    if (response.status === 204 || response.status === 304) return undefined;
    const text = await response.text();
    if (text === "") return undefined;
    if (/json/i.test(response.headers.get("content-type") ?? "")) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return text;
  }

  /**
   * `null` when the response is not a rate limit; otherwise the seconds to wait
   * (or `undefined` when GitHub gave nothing to compute one from).
   */
  private rateLimitWait(response: Response, rateLimit: RateLimit, message: string | undefined): number | undefined | null {
    const retryAfter = intHeader(response.headers, "retry-after");
    const exhausted = rateLimit.remaining === 0;
    const secondary = /secondary rate limit/i.test(message ?? "");
    const isLimit = response.status === 429 || (response.status === 403 && (exhausted || retryAfter !== undefined || secondary));
    if (!isLimit) return null;
    if (retryAfter !== undefined) return retryAfter;
    if (exhausted && rateLimit.resetAt) return Math.max(0, Math.ceil((rateLimit.resetAt.getTime() - Date.now()) / 1000));
    return undefined;
  }
}
