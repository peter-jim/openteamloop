# Review evidence with three read-only agents

Use Node.js 22 or later. Run from the repository root. The CLI works independently of the browser simulation, the GitHub report and the Paperclip handoff. It has no tool calls or approval path.

## Preview locally

```sh
node src/agents.mjs examples/evidence.json
```

The preview validates the file, prints the role assignments and limits, and exits with zero requests. It omits the source text. LOOP-17 is fictional. A product list promises a 30-day return window while the detail page shows 14 days for the same item. The evidence leaves the correct policy unresolved.

## Run against an approved model endpoint

Only use evidence a person has already reviewed and cleared for the chosen provider. The setting `reviewedForSharing` is an operator assertion. The CLI cannot establish permission or reliably detect sensitive material. Remove identifying details, secrets, private links and unnecessary text before preparing the file. Never pipe raw chat, transcripts, screenshots or repository diffs into this command.

Set these environment variables in a trusted shell or secret manager. Do not store credentials in the input file or command history.

| Variable | Value |
| --- | --- |
| `TEAMLOOP_ENDPOINT` | Full trusted OpenAI-compatible URL ending in `/chat/completions`, including the version prefix if needed. HTTPS required except for loopback HTTP on localhost, 127.0.0.1 or [::1]. Redirects, embedded credentials, queries and fragments are rejected. |
| `TEAMLOOP_MODEL` | Model identifier accepted by that endpoint. All three roles use the same model in separate calls. |
| `TEAMLOOP_API_KEY` | Bearer credential, 8–1024 printable ASCII characters excluding spaces. Optional on loopback. Unset it when running against an unauthenticated local service. |

```sh
node src/agents.mjs examples/evidence.json --run
```

This command sends evidence to the configured provider and may incur charges. It does not post to chat, create tickets, change files or publish results. Treat the returned text as untrusted draft material.

## How the work is divided

1. Two independent requests start together. The product role sees only product requirements, the engineering role only engineering observations. Each must return a JSON finding for every assigned ID, including a verbatim excerpt and an interpretation.
2. Local validation checks source coverage and matches each excerpt to its source. If either role fails, the other call may still incur costs. The reviewer does not start.
3. A fresh reviewer sees the validated excerpts and claims from both roles. It assesses contradictions and missing decisions, then proposes a next step. The CLI checks citation IDs, requires both roles in the proposal and at least two different sources per conflict. A valid citation does not guarantee the interpretation is right. A human should compare the draft with the original evidence, even if the model reports no blockers.

Successful live output includes `proposal`, `conflicts`, `blockers`, `humanReviewRequired: true` and an empty `actions` array. For LOOP-17 a useful review flags OBS-1 and OBS-2 and asks who can confirm the applicable policy. Choosing either return window without confirmation fails the human review.

## Input and limits

Use [the sample file](../examples/evidence.json) as a template. The CLI accepts a regular UTF-8 JSON file up to 16 KiB. Extra fields are rejected.

| Field | Rule |
| --- | --- |
| `task` | LOOP- followed by 1–8 digits with no leading zero |
| `reviewedForSharing` | Must be true |
| `evidence` | One to four entries of each kind |
| Entry fields | Exactly `id`, `kind` and `text`. Unique uppercase IDs up to 24 characters starting with a letter, then letters, digits, underscores or hyphens. Kind is `product` or `engineering`. Use a short single line of up to 500 JavaScript string units. |

Each invocation permits at most three requests, no automatic retries, a 30-second timeout per request and 32 KiB per response. Each request specifies `max_tokens: 600`, up to 1,800 requested output tokens in total. Input billing and actual token enforcement depend on the provider. Set cost limits there separately. A non-streaming response must contain one completed text choice with a JSON object. Invalid responses fail closed without printing endpoint error bodies.

## Verify offline

```sh
node --test test/agents.test.mjs
```

The tests use synthetic data and in-memory responses. They check parallelism, role separation, citation checks, endpoint validation, failure handling and mandatory human review. They make no provider requests.
