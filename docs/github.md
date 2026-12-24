# GitHub activity report

Use Node.js 22 or later. Run from the project root with a repository you can read. The example name is fictional.

```sh
node src/github.mjs demo-shop/catalog --hours 24
```

The command prints Markdown to standard output. The default is a rolling 24-hour window ending now. The window is shown in UTC. Pass a positive integer for hours. Only GitHub.com is supported.

For a private repository, inject `GITHUB_TOKEN` through your environment using a credential limited to the selected repository. Request read access for pull requests and checks. Omit the token for anonymous access to a public repository, subject to GitHub rate limits. The command makes GET requests only to `api.github.com`, refuses redirects and never writes a file, posts a message, or asks a model to summarize the results.

## Reading the report

- The [PR list](https://docs.github.com/en/rest/pulls/pulls) uses last update time, including open and closed PRs. A new comment may bring an old PR into the report. The author may have done no work during the window.
- Each PR appears under its author. Reviews appear under the reviewer when [submitted within the window](https://docs.github.com/en/rest/pulls/reviews). Descriptions, file changes and [check runs](https://docs.github.com/en/rest/checks/runs) refer to the current PR and its head commit. CI can change after the report runs.
- A merge or a passing check does not establish a production deployment. Deployment state stays unknown. Standalone commits, issues, legacy status checks and review comments outside formal reviews are excluded.
- The reader follows up to three pages of 100 results per endpoint and expands up to ten recent PRs. It shows up to three files ranked by volume and the first two added or removed lines available per file. Large or binary files may have no patch. The report identifies incomplete requests and limits. If the first PR page fails, the CLI exits unsuccessfully.
- Treat all repository text as untrusted. The reader masks the supplied credential, filters some common credential patterns and skips excerpts for selected sensitive filenames. Code and descriptions can still contain private information. Keep the report inside the repository's access boundary and review it before sharing.

## Programmatic use

```js
import { githubReport } from './src/github.mjs';

const markdown = await githubReport('demo-shop/catalog', {
  hours: 24,
  token: process.env.GITHUB_TOKEN,
});
```

The exported function returns a Markdown string asynchronously. Pass `now` and `fetchImpl` to supply a test clock and a simulated GitHub API. Run the offline tests with `node --test test/github.test.mjs`.

## Exhausted quota

An HTTP 429, or a 403 with zero remaining requests, stops further API calls for this report. An unavailable initial list fails the command. A partial report marks coverage gaps. Wait for the rate limit to reset before trying again. A missing report is never evidence of inactivity.
