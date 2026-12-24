# Lark 项目群接入 / Lark group setup

## 中文

1. 在 [Lark 开发者后台](https://open.larksuite.com/app) 新建企业自建应用，启用机器人。国际版使用 `LARK_DOMAIN=lark`，中国大陆飞书使用 `feishu`，两者的应用凭证各自独立。
2. 按下表申请应用身份权限。将 `LARK_APP_ID` 和 `LARK_APP_SECRET` 注入本地服务环境。不要把密钥写进代码、聊天或命令历史。
3. 在项目根目录运行 `npm ci`，再运行 `npm run team -- listen`。等待握手成功，让进程保持连接。在开发者后台的「事件与回调」选择长连接接收事件，保存后添加「接收消息」事件 `im.message.receive_v1`。此模式用于绑定，不会回复。无需公网回调地址。
4. 发布应用版本，按租户要求完成审批，将机器人加入**企业内部的私有普通群**。不支持公开群、外部群、话题群和一对一私聊。设置 `LARK_CHAT_ID` 为该群的 `oc_…` ID。确认每位群成员都能查看仓库摘要。可用 `LARK_ALLOWED_USERS=ou_1,ou_2` 限制谁能提问，填写该应用下的用户 open_id。留空时群内所有人都能提问。**回复对全群可见**。
5. 停止 `listen`，按 [README](../README.zh-CN.md) 配好 GitHub，再运行 `npm run team -- serve`。在群里通过成员选择器真正 @ 机器人，用纯文本发送下表命令。先试 `help`，再试 `今天` 并核对仓库链接。私聊、其他群、机器人消息、没有 @ 本机器人的消息均应被忽略。

## English

Create a custom app and enable its bot in the [Lark developer console](https://open.larksuite.com/app). Use the app scopes below. Inject `LARK_APP_ID` and `LARK_APP_SECRET` via your service environment. Use `LARK_DOMAIN=lark` for international Lark, or `feishu` for mainland Feishu.

Run `npm ci`, then `npm run team -- listen`. Keep it connected while selecting persistent connection under Events & Callbacks and subscribing to `im.message.receive_v1`. This setup mode sends no replies. Publish the app, obtain tenant approval as needed and add the bot to a **private internal group**. The service checks `chat_type=private`, `chat_mode=group` and `external=false` before posting. Set `LARK_CHAT_ID` to the group’s `oc_…` ID. Optional `LARK_ALLOWED_USERS` is a comma-separated list of user open IDs scoped to this app. An empty list lets all human group members ask. **Everyone in the group can read replies.** Check repository sharing permissions first.

Stop the setup process, configure GitHub following the [README](../README.md) and run `npm run team -- serve`. Select the actual bot mention in a plain text group message. Try `help`, then `today`, and verify the links. Direct messages, other groups, bots and unmentioned messages are ignored.

## 应用权限 / App scopes

| Scope | 用途 / Purpose |
| --- | --- |
| `application:bot.basic_info:read` | 识别本应用机器人 / Read the bot identity |
| `im:message.group_at_msg:readonly` | 只接收用户在群内 @ 本机器人的消息 / Receive user mentions in groups |
| `im:chat:read` | 检查目标群信息 / Inspect the target group |
| `im:message:send_as_bot` | 以机器人身份发送摘要和回复 / Send reports and replies |

## 群里怎么问 / Example prompts

| 在机器人后输入 / After the bot mention | 查询范围 / Result |
| --- | --- |
| `今天谁做了什么？` · `today` | 今天截至目前 / Today so far |
| `昨天 peter-jim` · `What did peter-jim do yesterday?` | 按 GitHub 登录名筛选昨天 / Yesterday by GitHub login |
| `近 7 天` · `last 7 days` | 包含今天 / Includes today |
| `今天 作者 张三` · `近7天 作者 Alex Smith` · `yesterday author Alex_W` | 按署名筛选 / Filter by author |
| `help` | 用法 / Usage |

API 模式使用 GitHub 登录名，SSH 模式使用 Git 署名。显式指定作者时，在日期后键入 `作者` 或 `author` 和完整署名，字段用空格隔开。署名支持中文等文字、数字、下划线、空格和连字符，最长 80 个字符。不要选择另一位 Lark 成员。群里无法切换仓库。每个应用只运行一个监听进程，多个连接会分摊事件。

Use the GitHub login in API mode or the Git author name in SSH mode. For names with spaces or underscores, type the period, `author` and the full name, separated by spaces. Use up to 80 letters, digits, underscores, spaces or hyphens. A second Lark mention cannot identify a GitHub user. Chat commands cannot select a repository. Run one listener per app because Lark distributes events across connections.

The [official Node SDK](https://github.com/larksuite/node-sdk#subscribing-to-events-using-long-connection-mode) expects a response within three seconds. The listener acknowledges receipt before running work. A process crash after acknowledgment may lose the query. Reissue it after recovery. See the [Lark permission reference](https://open.larksuite.com/document/mcp_open_tools/integrating-agents-with-feishu/overview?lang=en-US) for scope descriptions.
