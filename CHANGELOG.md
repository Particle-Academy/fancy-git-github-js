# Changelog

All notable changes to `@particle-academy/fancy-git-github` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Pre-1.0: breaking changes land in MINOR releases.** Read the entry, not the
> version number.

## [Unreleased]

## [0.5.0] - 2026-12-26

### Security

- **A base URL must use https.** `GitHubProvider` and `GitHubClient` accepted a
  plain `http` base URL and sent the access token over it unencrypted, readable by
  anything on the network path. It is now refused with `invalid_argument` before
  anything is sent, as the GitLab adapter already does. So is a base URL that is
  empty or relative, has credentials, a query, a fragment, whitespace, a control
  character or a backslash, or whose path is not made of plain segments. The
  message never repeats the URL, which may hold a password.

  **What you must do:** upgrade. If you pass an `http` base URL, change it to
  `https` and replace the token, because it has been sent in the clear. If your base
  URL carries a user name or password, take it out. `https://host/api/v3`
  still works for GitHub Enterprise.

- **A route can no longer send the token to another host.** `GitHubClient.request()`,
  `get()`, `post()` and `patch()` joined the route to the base URL as text, so a
  route such as `@evil.example/x` or `.evil.example/x` changed the host, and one
  with a dot segment left `/api/v3`. A route must now start with a single `/` and stay
  under the base URL, with no backslash, whitespace, control character or `.` or `..`
  segment, encoded or not. Anything else throws `invalid_argument` before anything is
  sent, and the message does not repeat the route. `GitHubProvider` was not affected:
  it builds its own routes.

  **What you must do:** upgrade if you call `GitHubClient` yourself. Start every route
  with `/`, and percent-encode a space, which the client used to encode for you. The
  `path` template does both for the values you give it. If a route ever came from
  input you do not control, replace the token.

### Fixed

- **`limit` is held to GitHub's 1 to 100 in `listReviews` and `listIssues`.** It was
  sent as given. GitHub serves at most 100, so a larger `limit` also made a full
  page look like the last one when there was no `Link` header. A `limit` that is
  not a number is the default, 30.

  **What you must do:** nothing. To read more than 100, follow `nextCursor`.

## [0.4.2] - 2026-12-23

### Fixed

- **The LICENSE file carries the full MIT text.** It was shortened before. The licence itself is unchanged, so there is nothing to do.

## [0.4.1] - 2026-12-22

### Security

- **A server's `Retry-After` can no longer stall a call.** On a 5xx, the
  client waited exactly as long as `Retry-After` said before retrying, so a
  server (or anything able to answer for it) could hold a call for hours, or
  past what `setTimeout` can represent; a negative value was passed straight
  through. Every server-supplied wait, on a 5xx and on a rate limit, is now
  held to between 0 and `maxRetryAfter` seconds (60 by default), as in the PHP
  twin. A rate limit longer than `maxRetryAfter` is still thrown as a
  `GitHubRateLimitError` rather than waited out.

  **What you must do:** upgrade. Nothing in your code changes.
- **The token is never sent to another origin on a redirect.** Requests used
  `fetch`'s default `redirect: "follow"`. Global `fetch` strips
  `Authorization` on a cross-origin hop, but a `fetch` passed in through the
  `fetch` option (a proxy agent, an instrumentation wrapper) is not bound to,
  and would carry the token to whatever host the `Location` named. Every
  request now uses `redirect: "manual"`, and the client follows a redirect
  itself only for a GET to the same origin (scheme, host and port) as the
  base URL, at most 5 times, which is what GitHub's own redirects for a
  renamed repository are. Any other redirect, and any redirect of a write, is
  a `GitError` with code `unknown`, and nothing is sent to the new location.

  **What you must do:** upgrade. If you pass your own `fetch` and a token may
  have been exposed this way, rotate it. If you deliberately point the adapter
  at a host that redirects to another, use the final host as the base URL.
- **An owner, repository name, ref or number can no longer change which API
  endpoint a request reaches.** `encodeURIComponent("..")` is still `..`, so an
  owner, name or revision of `.` or `..` moved the request to another path,
  with the token attached. Every interpolated path value now goes through
  `segment()`, which refuses, with `invalid_argument` and before anything is
  sent, a string that is empty, holds whitespace or a control character, or
  has a `.` or `..` component, and a number that is not a non-negative
  integer. A ref with a slash (`feature/x`) is still sent as one encoded
  segment.

  **What you must do:** upgrade. A real GitHub owner, repository or ref never
  takes any of these shapes, so valid calls are unaffected; if you pass input
  from users, catch `invalid_argument` as you would a 404.
- **The token no longer travels with an error.** A network failure was thrown
  as a `GitHubApiError` whose `cause` was the raw `fetch` error, and a fetch
  error (or what it chains) can quote the request's `Authorization: Bearer …`
  header; any logger that prints causes printed the token. An error built from
  GitHub's response body also carried whatever the server echoed, verbatim.
  Now a network failure carries no `cause`, only its reason as text, and the
  token is scrubbed (`[REDACTED]`) from that reason and from every string taken
  from a response body (`message`, `errors`, `documentationUrl`). A token
  holding whitespace, a control character or a non-ASCII character is refused
  with `invalid_argument` before anything is sent.

  **What you must do:** upgrade. If your logs may hold such errors, rotate the
  token. If your code read `error.cause` on a `GitHubApiError` with status 0,
  read `error.message` instead: it now carries the reason. A token with a
  trailing newline is now an error rather than a leak: trim it.
- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

## [0.4.0] — 2026-11-19

### Changed

- **BREAKING (only if you passed `client`): octokit is removed; the adapter
  talks to GitHub through its own small client on global `fetch`.** The
  `GitHubProviderOptions.client` option now takes a `GitHubClient` (exported
  from this package) instead of an `Octokit` instance.
  - **If you construct `new GitHubProvider({ token })` or `{ token, baseUrl }`,
    do nothing.** Every operation sends the same requests to the same endpoints
    and returns the same shapes, and the GitHub Enterprise base URL
    (`https://<host>/api/v3`) is still supported.
  - **If you passed `client: new Octokit(...)`**, pass `{ token, baseUrl }`
    instead, or `client: new GitHubClient({ token, baseUrl })`. Passing an
    Octokit instance now throws a `TypeError` that says so, rather than failing
    on the first request.
  - **If you caught Octokit's `RequestError`**, catch `GitHubApiError` instead.
    It keeps `status`, and adds GitHub's own message (`githubMessage`), the
    `requestId`, `documentationUrl`, validation `errors` and the response's
    `rateLimit`. A rate limit throws the subclass `GitHubRateLimitError` with
    `retryAfter` in seconds.
  - Requests now send `Authorization: Bearer <token>`,
    `Accept: application/vnd.github+json` and a pinned
    `X-GitHub-Api-Version: 2022-11-28`.
  - Retries follow Octokit's defaults where you would notice the difference: a
    rate limit is waited out ONCE when GitHub's wait is 60 seconds or less
    (`maxRetryAfter`), otherwise it throws; a 5xx or network failure is retried
    up to 3 times, but now only for idempotent methods. A `POST` is never
    replayed, because a gateway error can arrive after GitHub already created
    the issue or pull request.
  - Why: octokit was never approved as a dependency and fails the kit's
    three-month freshness rule for third-party code.
- CI: re-pin org third-party allowlist to 2614224

### Added

- `GitHubClient`, `GitHubApiError`, `GitHubRateLimitError`, `parseLinkHeader`
  and `GITHUB_API_VERSION` are exported, and `GitHubProviderOptions` takes a
  `fetch` to use instead of the global one (a proxy, or a test double).
- Every response carries its rate-limit headers (`limit`, `remaining`, `used`,
  `resetAt`, `resource`) and its parsed `Link` relations.

### Fixed

- **A pagination `Link` header over 8 KB now throws instead of being ignored.**
  Ignoring it ended `listReviews` / `listIssues` on the current page with no
  `nextCursor`, so a walk returned a short list that read as complete. It now
  throws a `GitError` (code `unknown`), as the GitLab adapter already did.
  `parseLinkHeader()` throws the same way for an over-cap header. GitHub's own
  headers are a few hundred bytes, so nothing to do unless you call
  `parseLinkHeader()` on headers you do not control.
- **GitHub's failures carry the fancy-git error code.** `GitHubApiError` (and
  `GitHubRateLimitError`) now extend fancy-git's `GitError`: `code` is the
  contract code (401/403 `auth`, 404 `not_found`, 400/422 `invalid_argument`,
  405 `unsupported`, 409 `conflict`, any rate limit `rate_limited`, otherwise
  `unknown`) and `exitCode` is the HTTP status. A 429 used to carry no code at
  all. Nothing to do: `status`, `githubMessage` and the subclasses are
  unchanged, and `instanceof GitHubApiError` still holds. Found by the
  fancy-labs git-adapter test.

- **`listReviews` and `listIssues` no longer offer a next page that does not
  exist.** The next cursor came from the page length alone, so a last page that
  happened to be exactly full sent the caller to fetch an empty page. It now
  follows GitHub's `Link` header (`rel="next"`), and falls back to the length
  only when there is no Link header at all. Nothing to do; a loop that follows
  `nextCursor` makes one fewer request.

- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.
- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.
- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.

### Fixed

- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

### Security

- **Two polynomial-time regexes in the new client are gone (CodeQL
  js/polynomial-redos, HIGH, alerts 1 and 2).** `parseLinkHeader` matched each
  `Link` header part with a backtracking regex, so a hostile or broken server
  at `baseUrl` could send a header that took seconds to parse (3.7 s for a
  100 KB header in the regression test); trimming trailing slashes from
  `baseUrl` had the same shape (6.7 s). Both now parse linearly with
  `indexOf`/`slice`, and a `Link` header longer than 8 KB
  (`MAX_LINK_HEADER_LENGTH`, exported) is ignored rather than parsed. Both
  regexes arrived with the octokit replacement above and were never in a
  release. **Nothing to do**: every Link header GitHub sends parses as before.
- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.
- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 8.3.5 (was 8.2.2), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## [0.3.0] — 2026-08-07

### Changed

- **BREAKING — Node 20 is no longer supported.** `engines.node` moves from `>=20` to `>=22`.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## [0.2.0] - 2026-07-31

### Added

- **Implements `IssueProvider`** — `listIssues`, `getIssue`, `createIssue`,
  `updateIssue`, `commentOnIssue`, against GitHub.com and GitHub Enterprise.

  **Nothing breaks.** The interface is optional and additive; existing callers
  are unaffected. Requires `@particle-academy/fancy-git` >= 0.2, where it lives.

  Two behaviours worth knowing, both tested:

  - **Pull requests are excluded from `listIssues`.** A pull request IS an issue
    in GitHub's data model and comes back from the issues endpoint carrying a
    `pull_request` key. Unfiltered, "list the open issues" answers with the open
    PRs mixed in — wrong in a way that reads as right until somebody counts.
    Pagination still follows what GitHub returned, not what survived the filter,
    so a page that happened to be all PRs does not stop the walk early.
  - **`getIssue` refuses a number that is a pull request** rather than returning
    it as an issue. Same numbering space, different thing, and handing one back
    as the other is how a workflow closes the wrong item.

  `updateIssue` sends only the keys you pass. `labels: []` clears them; an absent
  key leaves them alone.

### Changed

- `@particle-academy/fancy-git` peer widened to `>=0.2 <2.0`. **No action
  needed** — widening only adds candidates.

[0.2.0]: https://github.com/Particle-Academy/fancy-git-github-js/releases/tag/v0.2.0
