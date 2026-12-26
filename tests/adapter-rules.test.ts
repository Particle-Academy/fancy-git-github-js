/**
 * The rules every fancy-git adapter shares, in PHP, Node and Python: the token
 * only ever goes out over https, and a page size is always one the host takes.
 */
import { describe, expect, it } from "vitest";
import { GitError } from "@particle-academy/fancy-git";
import { GitHubClient, GitHubProvider } from "../src/index.js";
import { path } from "../src/client.js";
import { fakeFetch } from "./support/fake-fetch.js";

const TOKEN = "fake-token-0001";
const REF = { provider: "github" as const, owner: "acme", name: "app" };
const REPO = { id: 42, html_url: "https://github.com/acme/app", default_branch: "main", private: false, description: null };

async function caught(call: () => unknown): Promise<GitError> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    return error as GitError;
  }
  throw new Error("Expected a GitError, and none was thrown.");
}

describe("a base URL the token must not go to is refused before anything is sent", () => {
  it.each([
    ["plain http", "http://ghe.example.com", "must use https"],
    ["plain http to github.com", "http://api.github.com", "must use https"],
    ["upper-case HTTP", "HTTP://ghe.example.com", "must use https"],
    ["another scheme", "ftp://ghe.example.com", "must use https"],
    ["http with credentials", "http://hunter:hunter2@ghe.example.com", "must use https"],
    ["credentials", "https://hunter:hunter2@ghe.example.com", "must not contain credentials"],
    ["a user", "https://hunter2@ghe.example.com/api/v3", "must not contain credentials"],
    ["empty", "", "is empty"],
    ["relative", "ghe.example.com/api/v3", "absolute https URL"],
    ["scheme-relative", "//ghe.example.com", "absolute https URL"],
    ["no host", "https:///api/v3", "valid host name"],
    ["a space", "https://ghe.example.com /api/v3", "whitespace"],
    ["a leading space", " https://ghe.example.com", "whitespace"],
    ["a trailing newline", "https://ghe.example.com\n", "whitespace"],
    ["a control character", "https://ghe.example.com/\x00", "control characters"],
    ["a backslash", "https://ghe.example.com\\@evil.example", "backslash"],
    ["a query", "https://ghe.example.com?x=1", "query string"],
    ["a fragment", "https://ghe.example.com#x", "fragment"],
    ["a dot segment", "https://ghe.example.com/../x", "plain segments"],
    ["a bad port", "https://ghe.example.com:99999", "port"],
  ])("%s", async (_, baseUrl, why) => {
    const ways: Array<(fetch: typeof globalThis.fetch) => unknown> = [
      (fetch) => new GitHubProvider({ token: TOKEN, baseUrl, fetch }).repository(REF),
      (fetch) => new GitHubClient({ token: TOKEN, baseUrl, fetch }).get("/user"),
      (fetch) => new GitHubProvider({ client: new GitHubClient({ token: TOKEN, fetch }), baseUrl }).repository(REF),
    ];
    for (const way of ways) {
      const fetch = fakeFetch({ body: REPO });
      const error = await caught(() => way(fetch as unknown as typeof globalThis.fetch));

      expect(error.code).toBe("invalid_argument");
      expect(error.message).toContain(why);
      expect(error.message).not.toContain("hunter");
      expect(error.message).not.toContain("ghe.example");
      expect(fetch.calls).toHaveLength(0);
    }
  });

  it("a base URL that is not a string", async () => {
    const error = await caught(() => new GitHubClient({ baseUrl: 5 as unknown as string }));
    expect(error.code).toBe("invalid_argument");
  });
});

describe("the forms that work", () => {
  it.each([
    ["https://ghe.example.com", "https://ghe.example.com/repos/acme/app"],
    ["https://ghe.example.com/", "https://ghe.example.com/repos/acme/app"],
    ["https://ghe.example.com/api/v3", "https://ghe.example.com/api/v3/repos/acme/app"],
    ["https://ghe.example.com/api/v3//", "https://ghe.example.com/api/v3/repos/acme/app"],
    ["https://ghe.example.com:8443/api/v3", "https://ghe.example.com:8443/api/v3/repos/acme/app"],
  ])("%s", async (baseUrl, sent) => {
    const fetch = fakeFetch({ body: REPO });
    await new GitHubProvider({ token: TOKEN, baseUrl, fetch: fetch as unknown as typeof globalThis.fetch }).repository(REF);
    expect(fetch.calls.map((call) => call.url)).toEqual([sent]);
  });

  it("reduces a base URL to one canonical form", () => {
    expect(new GitHubClient({ baseUrl: "HTTPS://API.GitHub.com///" }).baseUrl).toBe("https://api.github.com");
    expect(new GitHubClient({ baseUrl: "https://[::1]:8443" }).baseUrl).toBe("https://[::1]:8443");
    // So a remote still matches however the host was typed, and any number of slashes are dropped.
    const provider = new GitHubProvider({ baseUrl: "https://GHE.example.com/api/v3//" });
    expect(provider.identify({ name: "origin", fetchUrl: "git@ghe.example.com:acme/app.git" })).toEqual({ ...REF, baseUrl: "https://ghe.example.com/api/v3" });
  });
});

describe("a limit is held to what GitHub accepts", () => {
  it.each([
    [undefined, "30"],
    [1, "1"],
    [100, "100"],
    ["20", "20"],
    [7.9, "7"],
    [500, "100"],
    [0, "1"],
    [-5, "1"],
    [Number.POSITIVE_INFINITY, "100"],
    [Number.NaN, "30"],
    ["abc", "30"],
    ["7&state=closed", "30"],
    [true, "30"],
    [null, "30"],
    [[5], "30"],
  ])("%s is sent as %s", async (limit, perPage) => {
    const fetch = fakeFetch({ body: [] }, { body: [] });
    const provider = new GitHubProvider({ fetch: fetch as unknown as typeof globalThis.fetch });

    await provider.listReviews(REF, { limit: limit as number });
    await provider.listIssues(REF, { limit: limit as number });

    expect(fetch.calls.map((call) => new URL(call.url).searchParams.get("per_page"))).toEqual([perPage, perPage]);
  });

  it("offers the next page when a full page of the held size came back", async () => {
    const pull = { id: 1, number: 1, title: "T", state: "open", html_url: "x", head: { ref: "f" }, base: { ref: "main" }, user: null };
    const fetch = fakeFetch({ body: Array.from({ length: 100 }, () => pull) });
    const page = await new GitHubProvider({ fetch: fetch as unknown as typeof globalThis.fetch }).listReviews(REF, { limit: 500 });
    expect(page.nextCursor).toBe("2");
  });
});

describe("a route the token must not go to is refused before anything is sent", () => {
  const routes: Array<[string, unknown]> = [
    ["a host change by userinfo", "@evil.example/x"],
    ["a longer host name", ".evil.example/x"],
    ["a port with a password", ":x@evil.example/"],
    ["another port", ":8443/x"],
    ["a relative route", "repos/acme/app"],
    ["an absolute URL", "https://evil.example/x"],
    ["two slashes", "//evil.example/x"],
    ["empty", ""],
    ["only a query", "?x=1"],
    ["a backslash", "/\\evil.example/x"],
    ["a leading space", " /user"],
    ["a space", "/repos/acme/a b"],
    ["a newline", "/user\n"],
    ["a tab", "/\t/evil.example"],
    ["a control character", "/user\x00"],
    ["a no-break space", "/user\u00A0"],
    ["a dot segment", "/../../admin"],
    ["a dot segment inside the API", "/repos/../user"],
    ["a single dot", "/./user"],
    ["a trailing dot segment", "/repos/.."],
    ["an encoded dot segment", "/%2e%2e/%2E%2E/admin"],
    ["a half-encoded dot segment", "/.%2e/admin"],
    ["dots around an encoded slash", "/repos/..%2F..%2Fadmin"],
    ["dots before a query", "/repos/..?x=1"],
    ["not a string", undefined],
  ];
  const calls: Array<[string, (client: GitHubClient, route: string) => unknown]> = [
    ["request", (client, route) => client.request("DELETE", route)],
    ["get", (client, route) => client.get(route)],
    ["post", (client, route) => client.post(route, {})],
    ["patch", (client, route) => client.patch(route, {})],
  ];

  for (const baseUrl of ["https://api.github.com", "https://ghe.example.com/api/v3"]) {
    it.each(routes)(`%s, against ${baseUrl}`, async (_, route) => {
      for (const [, call] of calls) {
        const fetch = fakeFetch({ body: {} });
        const client = new GitHubClient({ token: TOKEN, baseUrl, fetch: fetch as unknown as typeof globalThis.fetch });
        const error = await caught(() => call(client, route as string));

        expect(error.code).toBe("invalid_argument");
        expect(error.message).toContain("route");
        expect(error.message).not.toMatch(/evil|admin|acme/);
        expect(fetch.calls).toHaveLength(0);
      }
    });
  }

  it.each([
    ["https://api.github.com", "/user", "https://api.github.com/user"],
    ["https://api.github.com", "/", "https://api.github.com/"],
    ["https://api.github.com", "/search/issues?q=is%3Aopen+a/../b", "https://api.github.com/search/issues?q=is%3Aopen+a/../b"],
    ["https://api.github.com", "/repos/acme/app/compare/v1.0...feature%2Fx", "https://api.github.com/repos/acme/app/compare/v1.0...feature%2Fx"],
    ["https://api.github.com", "/repos/acme/.github", "https://api.github.com/repos/acme/.github"],
    ["https://ghe.example.com:8443/api/v3", "/user", "https://ghe.example.com:8443/api/v3/user"],
    ["https://ghe.example.com/api/v3/", path`/repos/${"acme"}/${"app"}/git/ref/${"heads/a b".replace(" ", "-")}`, "https://ghe.example.com/api/v3/repos/acme/app/git/ref/heads%2Fa-b"],
  ])("%s takes %s", async (baseUrl, route, url) => {
    const fetch = fakeFetch({ body: {} });
    await new GitHubClient({ token: TOKEN, baseUrl, fetch: fetch as unknown as typeof globalThis.fetch }).get(route);
    expect(fetch.calls.map((call) => call.url)).toEqual([url]);
  });
});
