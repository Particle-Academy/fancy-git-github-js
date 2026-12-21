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
