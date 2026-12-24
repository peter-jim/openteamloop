# OpenTeamLoop

**One work ID from a chat message to a reviewed handoff.** Collect the evidence, let two agents investigate in parallel, and ask a third to check what is still missing.

[中文说明](README.zh-CN.md) · [Product plan](docs/product.md) · [中文产品方案](docs/product.zh-CN.md) · [MIT](LICENSE)

Imagine a product listing says “30 days to return” while the detail page says “14.” Someone flags it in chat. A meeting clarifies “check first, don't change anything.” A teammate withdraws a claim that the fix shipped. What should a coding agent do tonight?

OpenTeamLoop keeps the conflicting observations, drops the withdrawn claim and stops short of choosing a policy. You can review what each role received before you decide whether to hand work to another system.

## Try it offline

Open [public/index.html](public/index.html) **from your local copy** or run the server below. The Chinese demo uses fictional data. Try approving a sample rule, withdrawing it, or following a simulated patch through independent review. The handoff editor can also export your own unapproved draft as JSON.

Node.js 22+ · No package installation, account, model or key required for the local examples.

```sh
git clone https://github.com/peter-jim/openteamloop.git
cd openteamloop
npm test
npm start
```

Visit [127.0.0.1:4317](http://127.0.0.1:4317). The server only serves the demo files. Refreshing clears the simulation.

### Follow LOOP-17 from your terminal

```sh
# Ten deliveries → one work item with five active, shareable entries
node src/inbox.mjs examples/events.json

# Prepare an evidence bundle that still requires a human sharing review
node src/inbox.mjs examples/events.json --evidence LOOP-17

# Preview the three roles using a smaller, reviewed fictional fixture
node src/agents.mjs examples/evidence.json

# Inspect a possible handoff without creating an issue
node src/paperclip.mjs examples/handoff.json
```

The example files are separate snapshots. Source IDs belong to a snapshot. Review any exported file and its destination before marking it shareable or approved. Never send raw private messages or credentials to a model.

## What runs in 0.1

| Component | Behavior | Network boundary |
| --- | --- | --- |
| [Inbox](docs/inbox.md) | Resolve duplicates, revisions, private records and withdrawals from a normalized batch | Local only. No live chat ingestion |
| [Agent review](docs/agents.md) | Product and engineering extract findings separately. A reviewer reconciles them. Code validates exact quotes and source IDs | Offline plan by default. `--run` uses your configured chat completions endpoint, up to three requests |
| [GitHub digest](docs/github.md) | Group recent PRs and reviews by person with file excerpts, checks and coverage gaps | Explicit read-only calls to the GitHub API |
| [Paperclip handoff](docs/paperclip.md) | Preview an issue. Guard against duplicate submissions with local receipts | A reviewed file, credentials and `--apply` are required to create one unassigned backlog item |

For a read-only digest, run `node src/github.mjs OWNER/REPO --hours 24` with a repository you are allowed to inspect. Review the output locally before sharing. It may include private code snippets.

### How the review works

```text
approved evidence  ┬─ product observations ─────┐
                   └─ engineering observations ─┴─ citation checks → reviewer → human decision
```

Each role can use the same model in an independent request. There is no shell access or publishing tool in the review loop. The model may still misinterpret a valid quote. A person checks the recommendation, decides what can be shared, and prepares a separate task.

## Scope and contributions

This is an early toolkit. The demo illustrates the proposed workflow. Connecting to live conversations, joining calls, scheduling overnight code changes and publishing content are [planned work](docs/product.md). No third-party service is bundled.

Run `node --test` before a change. Tests use mocked external services and a temporary loopback server. Please use fictional fixtures, document the smallest permissions needed, and test the failure path. Keep working files under the ignored `local/` directory. Never include private logs or real customer data in issues or PRs.

[License](LICENSE) · [Contribution guide](CONTRIBUTING.md)
