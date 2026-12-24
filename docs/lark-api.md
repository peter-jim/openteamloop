# Lark 机器人出站与测试群 / Lark delivery and pilot chat

国际版使用 `lark`，中国大陆飞书使用 `feishu`。两者均使用启用了机器人能力的企业自建应用。已有项目群可以按[群接入指南](lark-events.md)手动配置。新建测试群时，只邀请本次授权应用的本人。建群会改变线上状态，群信息查询不会发消息。

Use a custom app with the bot feature enabled. The international endpoint is `open.larksuite.com` (default `lark`). The mainland endpoint is `open.feishu.cn` (`feishu`). Credentials belong to one platform and app. See [group setup](lark-events.md) to use an existing chat.

## 权限 / App identity scopes

| Scope | 用途 / Purpose |
| --- | --- |
| `application:bot.basic_info:read` | 读取自身机器人身份 / Read the bot identity |
| `im:chat:read` | [检查群信息](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get) / Check the destination and owner |
| `im:chat:create` | 仅新建[测试群](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/create)时需要 / Only when creating a pilot group |
| `im:message:send_as_bot` | 以机器人身份[发消息](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)或[回复](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/reply) / Send scheduled updates and replies |
| `im:message.group_at_msg:readonly` | 群内提问时订阅 `im.message.receive_v1` / Receive user mentions for chat commands |

[Lark 一键注册的默认权限](https://open.larksuite.com/document/mcp_open_tools/integrating-agents-with-feishu/overview?lang=en-US)包括建群，也包含云文档读写、批量发消息等额外权限。授权前请核对确认页。若实际权限超出团队允许的范围，改用开发者后台手动配置。

Lark’s standard one-click app preset includes group creation and additional permissions such as document editing and bulk messaging. Check the actual consent screen before approving. Use a manually configured app when the requested permissions exceed your team’s policy. Existing apps may require publication or administrator approval for changed scopes.

## 代码接口 / Client contract

Import `larkClient` from [src/lark-api.mjs](../src/lark-api.mjs) in Node.js 22+. Construct a client with `{ appId, appSecret, domain }` from private configuration. Keep every environment file, registration link, credential and chat ID out of version control and public logs.

- `botInfo()` returns `{ openId, name }`. The bot open ID identifies the bot to the event filter. The authorizing user has a separate open ID.
- `chatInfo(chatId)` returns `name` and, when available, `ownerId`, `chatMode`, `chatType`, `external`, `userCount` and `botCount`. A group name alone cannot establish membership or posting rights. The two probes authenticate the app and make read-only queries.
- `createChat({ ownerId, uuid })` creates **OpenTeamLoop · Pilot**. Supply the authorizing user’s `open_id` from this app’s registration result. Never take this value from a chat command. The app requests an internal, private group with join approval. It names that user as owner and sole human invitee. Lark adds the creating bot automatically. The bot receives no manager role. Keep the returned `chatId` and check [group details](https://open.feishu.cn/document/server-docs/group/chat/intro) before sharing any repository activity. Confirm the owner matches, the group is private and internal, and only one human and one bot are present. Recheck access whenever membership changes.
- `send({ chatId, text, uuid })` posts immediately to the selected group. The caller controls the schedule. Adding `replyTo` selects the reply endpoint, which routes by message ID alone. Use the chat ID and message ID from the same validated, authorized event. The result is `{ messageId }`. Everyone in the chat can read the message.

## 投递边界 / Delivery behavior

OpenTeamLoop limits each plain-text message to 3,500 UTF-8 bytes and rejects inline Lark mention tags. The caller must remove sensitive content and verify the audience. The client checks for its own app secret and current tenant token in text. It cannot recognize every secret.

Use a distinct, stable UUID for each logical operation. The client accepts 1–50 ASCII letters, digits or `._:-`. Keep the same UUID on a retry. Lark’s [message deduplication window](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US) is one hour. Save the group ID after creation. If a response is lost, check the group or delivery history before repeating a write. The client never automatically retries a write.

The [tenant token](https://open.larksuite.com/document/server-docs/authentication-management/access-token/tenant_access_token_internal) stays in memory. Concurrent requests share one refresh, starting up to 60 seconds before expiry on the next call. Each HTTP request has a 15-second timeout. Redirects and custom hosts are rejected. Failures omit platform messages and payloads. Use the HTTP status and [numeric platform code](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code) for diagnosis.

Run `node --test test/lark-api.test.mjs` for simulated responses only. No credentials or network access are needed.
