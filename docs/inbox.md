# Merge a local batch of evidence

Use Node.js 22 or later. Both commands read one regular UTF-8 JSON file and print JSON to standard output. They do not change the input, open a network connection, send messages or grant permissions.

```sh
node src/inbox.mjs examples/events.json
node src/inbox.mjs examples/events.json --evidence LOOP-17
```

[The fictional batch](../examples/events.json) contains ten deliveries from five channels. One is a duplicate, one is private, one meeting statement was revised and one Slack observation was withdrawn. The preview shows five active entries for a single task. The MOCK-42 listing fixture says 30 days and the detail page says 14 days. The correct policy and production status remain unresolved.

## Input contract

Prepare one complete JSON array per authorized workspace and audience, up to 2,000 events and 1 MiB. Different platform tenants may share the same work ID. Separate unrelated teams into separate files. Only include data authorized for local processing. Replace private originals with placeholders before ingestion. The program does not verify identities or sharing permissions.

| Field | Meaning |
| --- | --- |
| `channel` | One of `wechat`, `lark`, `slack`, `meet`, `github` |
| `tenant` | A stable, pseudonymous source namespace. Include the conversation namespace if message IDs are only unique per conversation. |
| `messageId` | Immutable event ID within this channel and tenant. Assign a fresh ID for each edit or withdrawal. Retain the same ID on retries. |
| `task` | Explicit work ID, `LOOP-` and 1–8 digits without a leading zero. Similar wording or item numbers never create a link. |
| `kind` | `product` or `engineering` for entries with text |
| `visibility` | `private` or `shareable`. Shareable covers this preview audience only. |
| `text` | Nonempty normalized excerpt up to 500 UTF-16 code units |
| `supersedes` | For an edit, supply the previous effective message ID and all the text-entry fields. |
| `withdraws` | For a withdrawal, supply only this target ID plus `channel`, `tenant`, `messageId` and `task`. |

Identifiers for tenants, messages and targets are case sensitive and accept 1–96 ASCII letters, digits, dots, colons, underscores or hyphens. Unexpected fields fail validation. The input should use unique JSON object keys.

## Resolution and review

- The exact combination of channel, tenant and message ID identifies a delivery. Equivalent repeats collapse. Conflicting data for a reused ID rejects the whole file.
- An edit or withdrawal must refer to a member of the same channel, tenant and task. Edits retain the kind. Events may arrive in any order. Missing targets, forks, cycles and successors to withdrawals reject the batch.
- Only the final text in each chain can appear. A withdrawal or any private event in a chain suppresses the entire chain. Create a separate, explicitly cleared, sanitized entry when a summary is needed. Commands in the text remain untrusted evidence. The tool does not detect private information incorrectly marked shareable.
- Preview IDs such as `REQ-1` and `OBS-1` are local to each task snapshot. Keep the matching preview for attribution. Regenerating after edits can renumber them. This CLI has no history across invocations. Rebuild from the full batch after any change and discard stale exports.
- Evidence export accepts one to four active entries of each kind and applies the [agents CLI](agents.md) text filters. The output omits channel metadata and sets `reviewedForSharing` to false. A human must inspect the exported text and the intended provider before manually setting the flag in a separate copy. This check never approves a write, deployment, or publication.

There are no live platform adapters, attachment readers, semantic merging, policy decisions, or automatic downstream calls. Run `node --test test/inbox.test.mjs` to check the offline fixture and failure cases.
