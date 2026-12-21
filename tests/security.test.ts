/**
 * What a hostile server, remote or caller gets out of the adapter: never the
 * token. The cases are the ones the Python twin (fancy-git-github-py,
 * tests/test_hostile.py) already holds; each was found missing here while
 * porting.
 */
import { describe, expect, it } from "vitest";
import { GitError } from "@particle-academy/fancy-git";
import { GitHubClient } from "../src/client.js";
import { GitHubProvider } from "../src/index.js";
import { fakeFetch } from "./support/fake-fetch.js";

/** A token of no recognisable shape, so fancy-git's generic redaction cannot stand in for the adapter's own scrub. */
const TOKEN = "Zq7Lm2Vx9Pw4-opaque";
const REF = { provider: "github" as const, owner: "acme", name: "app" };
const REPO = { id: 42, html_url: "https://github.com/acme/app", default_branch: "main", private: false };
const noSleep = async () => {};

function provider(fetch: typeof globalThis.fetch, token = TOKEN): GitHubProvider {
  return new GitHubProvider({ client: new GitHubClient({ token, fetch, sleep: noSleep }) });
}

async function caught(call: () => Promise<unknown>): Promise<GitError> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(GitError);
    return error as GitError;
  }
  throw new Error("Expected a GitError, and none was thrown.");
}

/** Everything a logger could print: message, stack, every own property (non-enumerable ones too, `cause` included), recursively. */
function everyText(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || typeof value !== "object") return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const own = Object.getOwnPropertyNames(value).map((key) => `${key}=${everyText((value as Record<string, unknown>)[key], seen)}`);
  return [String(value), ...own].join("\n");
}

/**
 * A fetch that follows redirects itself unless told `redirect: "manual"`, and
 * forwards every header as it goes, as an injected fetch (a proxy agent, an
 * instrumentation wrapper) is free to. Global fetch strips Authorization on a
 * cross-origin hop; nothing obliges an injected one to.
 */
function followingFetch(routes: Record<string, { status: number; location?: string; body?: unknown }>) {
  const sent: Array<{ url: string; authorization: string | null; redirect: RequestRedirect | undefined }> = [];
  const fetch = (async (input: string, init: RequestInit = {}) => {
    let url = input;
    for (let hop = 0; hop < 10; hop++) {
      sent.push({ url, authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect });
      const route = routes[url] ?? { status: 404, body: { message: "no route" } };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (route.location) headers.location = route.location;
      const response = new Response(route.body === undefined ? null : JSON.stringify(route.body), { status: route.status, headers });
      if (route.location && init.redirect !== "manual") {
        url = new URL(route.location, url).toString();
        continue;
      }
      return response;
    }
    throw new Error("too many hops");
  }) as unknown as typeof globalThis.fetch & { sent: typeof sent };
  fetch.sent = sent;
  return fetch;
}

describe("the token never follows a redirect to another origin", () => {
  const START = "https://api.github.com/repos/acme/app";

  for (const status of [301, 302, 303, 307, 308]) {
    for (const location of [
      "https://evil.example/steal",
      "http://api.github.com/repos/acme/app",
      "https://api.github.com:444/x",
      "https://api.github.com.evil.example/x",
      "//evil.example/x",
    ]) {
      it(`does not follow a ${status} to ${location}`, async () => {
        const target = new URL(location, START).toString();
        const fetch = followingFetch({ [START]: { status, location }, [target]: { status: 200, body: REPO } });

        const error = await caught(() => provider(fetch).repository(REF));

        expect(error.code).toBe("unknown");
        expect(fetch.sent.map((hop) => hop.url)).toEqual([START]);
      });
    }
  }

  it("follows a renamed-repository redirect on the same origin, with the token", async () => {
    const fetch = followingFetch({ [START]: { status: 301, location: "/repositories/42" }, "https://api.github.com/repositories/42": { status: 200, body: REPO } });

    expect((await provider(fetch).repository(REF)).id).toBe("42");
    expect(fetch.sent.map((hop) => hop.url)).toEqual([START, "https://api.github.com/repositories/42"]);
    expect(fetch.sent[1]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("never redirects a write, even on the same origin", async () => {
    const pulls = "https://api.github.com/repos/acme/app/pulls";
    const fetch = followingFetch({ [pulls]: { status: 307, location: "/x" }, "https://api.github.com/x": { status: 201, body: {} } });

    await caught(() => provider(fetch).createReview(REF, { title: "T", sourceBranch: "f", targetBranch: "main" }));

    expect(fetch.sent.map((hop) => hop.url)).toEqual([pulls]);
  });

  it("ends a same-origin redirect loop", async () => {
    const fetch = followingFetch({ [START]: { status: 302, location: START } });

    await caught(() => provider(fetch).repository(REF));

    expect(fetch.sent.length).toBeLessThanOrEqual(6);
  });
});

describe("a server's Retry-After is held to 0..maxRetryAfter seconds", () => {
  function recording(...responses: Parameters<typeof fakeFetch>) {
    const slept: number[] = [];
    const fetch = fakeFetch(...responses);
    const github = new GitHubProvider({ client: new GitHubClient({ token: TOKEN, fetch, sleep: async (ms) => { slept.push(ms); } }) });
    return { github, slept, fetch };
  }

  for (const [after, ms] of [["-1", 0], ["3600", 60_000], ["99999999999999999999", 60_000], ["1e9", 60_000], ["2", 2_000]] as const) {
    it(`a 5xx with Retry-After ${after} waits ${ms} ms`, async () => {
      const { github, slept } = recording({ status: 503, body: { message: "down" }, headers: { "retry-after": after } }, { body: REPO });
      await github.repository(REF);
      expect(slept).toEqual([ms]);
    });
  }

  it("a rate limit with a negative Retry-After waits nothing", async () => {
    const { github, slept } = recording({ status: 429, body: { message: "slow" }, headers: { "retry-after": "-5" } }, { body: REPO });
    await github.repository(REF);
    expect(slept).toEqual([0]);
  });

  it("a rate limit longer than the cap is thrown, not waited", async () => {
    const { github, slept } = recording({ status: 429, body: { message: "slow" }, headers: { "retry-after": "3600" } }, { body: REPO });
    expect((await caught(() => github.repository(REF))).code).toBe("rate_limited");
    expect(slept).toEqual([]);
  });
});

describe("owner, name and refs cannot move the request", () => {
  const NEW_PULL = { title: "T", sourceBranch: "f", targetBranch: "main" };

  it("refuses an owner or name that is not one plain segment, before anything is sent", async () => {
    for (const [field, value] of [["owner", "."], ["owner", ".."], ["name", "."], ["name", ".."], ["owner", ""], ["name", "app\n"]] as const) {
      const fetch = fakeFetch({ body: REPO });
      const error = await caught(() => provider(fetch).repository({ ...REF, [field]: value }));
      expect(error.code).toBe("invalid_argument");
      expect(fetch.calls).toHaveLength(0);
    }
  });

  it("refuses a dot-segment owner in every operation", async () => {
    const fetch = fakeFetch();
    const github = provider(fetch);
    const ref = { ...REF, owner: ".." };
    for (const call of [
      () => github.listReviews(ref),
      () => github.getReview(ref, 1),
      () => github.createReview(ref, NEW_PULL),
      () => github.compare(ref, "main", "f"),
      () => github.checks(ref, "main"),
      () => github.listIssues(ref),
      () => github.getIssue(ref, 1),
      () => github.createIssue(ref, { title: "T" }),
      () => github.updateIssue(ref, 1, { title: "T" }),
      () => github.commentOnIssue(ref, 1, "x"),
    ]) {
      expect((await caught(call)).code).toBe("invalid_argument");
    }
    expect(fetch.calls).toHaveLength(0);
  });

  it("refuses a dot-segment revision or ref", async () => {
    for (const value of [".", "..", "", "../../user", "main\r\n"]) {
      const fetch = fakeFetch();
      const github = provider(fetch);
      for (const call of [() => github.checks(REF, value), () => github.compare(REF, value, "main"), () => github.compare(REF, "main", value)]) {
        expect((await caught(call)).code).toBe("invalid_argument");
      }
      expect(fetch.calls).toHaveLength(0);
    }
  });

  it("refuses a number that is not an integer", async () => {
    const fetch = fakeFetch();
    const error = await caught(() => provider(fetch).getIssue(REF, ".." as unknown as number));
    expect(error.code).toBe("invalid_argument");
    expect(fetch.calls).toHaveLength(0);
  });

  it("still sends a ref with a slash, as one encoded segment", async () => {
    const fetch = fakeFetch({ body: { check_runs: [] } }, { body: { statuses: [] } });
    await provider(fetch).checks(REF, "feature/x");
    expect(fetch.calls[0]!.url).toBe("https://api.github.com/repos/acme/app/commits/feature%2Fx/check-runs");
  });
});

describe("the token never appears in an error", () => {
  it("a network failure that quotes the Authorization header leaves no trace of the token", async () => {
    const fetch = (async (_url: string, init: RequestInit = {}) => {
      const auth = new Headers(init.headers).get("authorization");
      throw new TypeError("fetch failed", { cause: new Error(`proxy rejected Authorization: ${auth} (${TOKEN})`) });
    }) as typeof globalThis.fetch;

    const error = await caught(() => provider(fetch).createReview(REF, { title: "T", sourceBranch: "f", targetBranch: "main" }));

    expect(error.code).toBe("unknown");
    expect(everyText(error)).not.toContain(TOKEN);
  });

  it("an error body that echoes the token is scrubbed", async () => {
    for (const [status, body] of [
      [401, { message: `bad credentials ${TOKEN}` }],
      [422, { message: `${TOKEN}${TOKEN}` }],
      [404, `not json ${TOKEN}`],
      [429, { message: `slow ${TOKEN}` }],
    ] as const) {
      const fetch = fakeFetch({ status, body, headers: status === 429 ? { "retry-after": "600" } : {} });
      const error = await caught(() => provider(fetch).createReview(REF, { title: "T", sourceBranch: "f", targetBranch: "main" }));
      expect(everyText(error)).not.toContain(TOKEN);
      expect(error.message).toContain("[REDACTED]");
    }
  });

  it("a malformed token is refused before anything is sent, without echoing it", async () => {
    for (const token of [`${TOKEN}\n`, `${TOKEN}\r\nX-Evil: 1`, "Zq7Lm2Vx9 Pw4-opaque", "Zq7Lm2Vx9\u0000Pw4-opaque", "tökén-Zq7Lm2Vx9"]) {
      const fetch = fakeFetch({ body: REPO });
      const error = await caught(() => provider(fetch, token).repository(REF));
      expect(error.code).toBe("invalid_argument");
      expect(fetch.calls).toHaveLength(0);
      expect(everyText(error)).not.toContain("Zq7Lm2Vx9");
    }
  });
});
