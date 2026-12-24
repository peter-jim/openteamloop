# Hand off a reviewed task to Paperclip

This optional Node.js 22+ CLI prepares one unassigned backlog issue. It does not read chat history, assign an agent, run a workflow, or synchronize later changes. The browser demo and the GitHub report run independently.

## Preview locally

Run from the repository root. No credentials, packages, network calls or local receipts are required for a preview.

```sh
node src/paperclip.mjs examples/handoff.json
```

Review the entire `issue` object. The CLI prefixes the title with the local task ID and includes the revision, brief and acceptance criteria in the description. Only `title`, `description` and `status` go into the [Paperclip Issues API](https://docs.paperclip.ing/reference/api/issues/). The status is always `backlog`. A person can assign the issue later in Paperclip.

Use a UTF-8 JSON object of at most 64 KiB with exactly these fields. Text limits use JavaScript string length.

| Field | Accepted values |
| --- | --- |
| `id` | An uppercase letter followed by up to 15 uppercase letters or digits, a hyphen and a positive integer of up to 12 digits without leading zeros. Example `LOOP-17` |
| `revision` | Positive safe integer |
| `title` | Nonblank single line, up to 160 characters |
| `brief` | Nonblank text, up to 4,000 characters |
| `acceptance` | 1–12 nonblank single lines, up to 500 characters each |
| `approved` | Boolean. Preview accepts either value. Submission requires `true` |

**Approval belongs to the operator.** The flag only records a decision. It does not authenticate a reviewer. Create your own reviewed file outside the repository. Remove private messages, secrets, unsolicited instructions and anything the destination audience may not see. Check the rendered text, links and mentions before submitting. Never run `--apply` directly on user or agent input.

## Optional submission

Choose one trusted instance and a company you are authorized to write to. Configure the following environment variables in the operator's environment. Use a secret manager for the token.

| Variable | Value |
| --- | --- |
| `PAPERCLIP_BASE_URL` | Canonical HTTPS origin such as `https://paperclip.example.invalid`, with no credentials, path, query or fragment. An optional trailing slash is accepted. HTTP is allowed only on localhost, 127.0.0.1 or [::1] |
| `PAPERCLIP_COMPANY_ID` | Destination company UUID |
| `PAPERCLIP_API_KEY` | Bearer token authorized to create issues for that company |

Check the destination independently. The preview omits the environment configuration. Use the same reviewed file for both commands.

```sh
node src/paperclip.mjs /path/to/reviewed.json
# The next command creates a real backlog issue.
node src/paperclip.mjs /path/to/reviewed.json --apply
```

The CLI sends a single POST to `/api/companies/{companyId}/issues`, refuses redirects and uses a 15-second timeout. A successful response must include an issue UUID in `id`. Verify that issue and its access settings in Paperclip.

## Duplicate prevention and recovery

Before sending, the CLI exclusively creates a receipt under `~/.openteamloop/paperclip/` and flushes it to disk. The filename is derived from the destination URL and task ID. The receipt contains timestamps, local ID, revision, body digest and, on success, the remote issue UUID. Keep this directory private and persistent.

- A second attempt from the same receipt directory for this destination and ID is blocked, including a newer revision. Update the existing issue manually.
- A timeout, non-success status, unexpected response, process interruption or incomplete receipt leaves the outcome uncertain. Search the destination for the exact `[LOOP-17]`-style title prefix, then compare the revision and brief. Check server logs with an administrator when needed. Do not retry while creation could still be pending.
- If the issue exists, retain the receipt. Only after confirming that no issue was created and no request is still in flight may the operator archive the specific reservation outside that directory, repeat the preview and explicitly submit again. There is no force flag.
- This is a local guard. A different home directory, deleted receipt, separate runner or alternate hostname can bypass it. Use a single operator and persistent receipt directory per destination. Multiple workers would need a shared durable ledger.

## Offline checks

```sh
node --test test/paperclip.test.mjs
```

Tests use an injected mock transport and temporary receipts. They do not contact Paperclip.

## 中文操作摘要

从项目根目录运行 `node src/paperclip.mjs examples/handoff.json`，仅预览交接内容。操作者负责核对授权、目标和正文，移除不应共享的内容。不要把聊天或模型输出直接当作已审批的指令。提交需提供上述三个环境变量、人工审核过的 `approved: true` 文件，并显式添加 `--apply`。该操作创建一条未分派的待办，不会自动调度 Agent。

同一目标和任务编号共用本地收据，修改版本号无法重复投递。发生超时、异常或进程中断时，先按编号到接收端核对，保留收据。只有确认任务从未创建且请求已结束后，才可人工归档这一个收据并重新审核。不同机器和账号的本地收据互不共享。
