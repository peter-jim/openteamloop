# OpenTeamLoop product plan

[中文详细方案](product.zh-CN.md)

People report a problem in chat, refine it in a meeting, and deliver a change in a repository. OpenTeamLoop aims to keep one work ID across those conversations so a teammate can ask “Is this fixed?” and get the evidence, remaining uncertainty, and next owner.

## What works today

Use these tools individually. Review each export before passing it to another tool.

| Entry point | What it does |
| --- | --- |
| [GitHub to Lark](team.md) | Private team chat queries, optional daily summaries and a filterable local report. |
| Local interactive simulation | Illustrates the workflow with fictional data. A change in the demo affects only the simulation. |
| [Local inbox](inbox.md) | Merges a prepared batch by explicit task ID, removes duplicates and resolves edits and withdrawals. |
| [Three-role review](agents.md) | Two read-only investigators work in parallel, then a reviewer checks citations and proposes next steps. Live analysis needs an explicit endpoint and operator opt-in. |
| Read-only GitHub report CLI | Reports visible repository activity within a selected window. A merge alone cannot establish what users see in production. |
| Manual Paperclip handoff CLI | Lets an operator prepare a handoff and explicitly submit approved work as a backlog issue. The operator checks the destination and outcome. |

Everything below is proposed design or acceptance criteria. Cross-channel task and meeting ingestion, identity resolution, task scheduling, overnight coding, and publishing workflows are future work.

## Follow one issue

**LOOP-17 · The product listing and detail page show different return windows for the same item.**

1. A teammate privately shares a screenshot with a WeChat bot and asks for an investigation. The system acknowledges LOOP-17 and keeps the screenshot private.
2. A colleague references LOOP-17 in Lark and adds the region and product variant. A meeting participant asks for a fix, then clarifies that the team should only investigate. That correction removes permission to edit.
3. Two investigators work in parallel. One checks which rule applies to this region, variant, and date. The other traces the displayed fields and checks a possible fix linked from Slack. A conflict between rules goes to a human owner.
4. If the rule is confirmed, no adequate fix exists, and the owner authorizes a patch, an engineering agent works in an isolated workspace. An independent reviewer checks matching conditions and legitimate exceptions.
5. The next morning the team could see **“Merged. Production verification pending.”** Closing the issue requires deployment evidence and a repeat check of both pages under the same conditions.

## Product decisions

One coordinator owns task identity, revision, scope, and progress. It delegates bounded work to product and engineering investigators, an implementer, and a reviewer. These roles run on demand. One writer may work on a given fix at a time. Revocations and pauses take priority over new work.

The coordinator deduplicates delivery by source and message ID. It links across channels using a work ID, explicit reference, or confirmed PR. Similar wording only suggests a match. A verified account link establishes identity across channels. Each response respects the audience of its destination, including the visibility of attachments and evidence.

An overnight job needs current authorization, known dependencies, testable acceptance criteria, and limits on cost, duration, and attempts. A cancellation stops new dispatches and requests cancellation of active runs. Each external write checks the current revision and permission again. An uncertain external result requires reconciliation before retrying.

## Reuse and build

| Proposed dependency | Reuse | Build here |
| --- | --- | --- |
| [OpenClaw](https://docs.openclaw.ai/channels/channel-routing) | Route WeChat, Slack, and Lark messages | Link identities, limit intake to approved conversations, classify intent, and filter replies by audience. Start with explicit requests. [Personal WeChat](https://github.com/openclaw/docs/blob/main/docs/channels/wechat.md) uses direct bot chats. |
| [Vexa](https://docs.vexa.ai/how-to/live-copilot) | Transcription and proposed actions for meetings with consent | Handle corrections, link evidence, and accept manually supplied notes when the bot cannot join |
| [Paperclip](https://docs.paperclip.ing/reference/api/routines/) | Task assignment, approval, schedules, and run history | Connect the local ID to one remote task, reconcile state, and return evidence to the requester |
| [Codex](https://docs.paperclip.ing/reference/adapters/codex/) | Repository investigation, patches, and test runs | Isolate workspaces, grant narrow permissions, and enforce review criteria |
| [Postiz](https://docs.postiz.com/public-api/posts/create) | Drafts, human scheduling, and [post metrics](https://docs.postiz.com/public-api/analytics/post) | Control publication rights and link each approved version to downstream outcomes |

## Two feedback cycles for distribution

Once LOOP-17 is verified in production and the material is cleared for public use, test two introductions to the same help article on one channel. One explains how to find the return window. The other explains why selecting the right variant matters.

- **After each trial**, agents compare visits, reported resolution, and repeat questions using separate tracking links. They propose one change for the next draft and flag missing data, small samples, or timing differences.
- **Each week**, a person checks accuracy and exceptions, reviews whether readers actually resolved the problem, and chooses whether to continue. A human schedules the approved version. The writing agent can only submit drafts because [Postiz review links](https://docs.postiz.com/general/approvals) do not enforce a publishing gate.

## Milestones and release checks

| Priority | Deliverable | Acceptance check |
| --- | --- | --- |
| M0 · Available today | Simulation, batch inbox, three-role analysis, GitHub digest and manual handoff | Check each input and output separately |
| M1 · P0 candidate | One approved chat, one repository, work ID lookup, read-only evidence, manual handoff | Duplicate delivery creates one item. A similar report about a different product stays separate. The remote task is traceable. |
| M2 · P0 first release | In-thread status, daily summary, additions, pauses, revocations, audience checks | Claims link to evidence or say “unknown.” Private screenshots remain private. A merge never counts as proof of deployment. |
| M3 · P1 pilot | Cross-channel updates, live investigation, authorized overnight patch | Replay LOOP-17 with a correction, revoked access, exhausted budget, and an existing fix. Block every unauthorized write. |
| M4 · P2 pilot | One-channel distribution experiment | A retry creates no duplicate draft. Nothing goes live without approval. Results inform the next hypothesis. |

Compare against similar manually handled work. Track time to first useful evidence, time to acceptance, human review and rework minutes, and incremental spend per accepted outcome. Include retries and failures. With zero accepted outcomes, report total spend and failure reasons. Keep subscription fees, capacity limits, and metered costs separate. Over time, check for fewer repeat issues and fewer repeat questions.
