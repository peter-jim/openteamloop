# GitHub → Lark 团队日报

[English quick start](#english-quick-start) · [接收事件](lark-events.md) · [应用权限和投递](lark-api.md)

成员在项目群 @ 机器人问「今天谁做了什么」，机器人回复该时间段的成员活动、覆盖范围和 GitHub 证据。日报由代码直接整理，运行时不会调用大模型。产品和工程 Agent 的交叉分析仍走[独立的审批流程](agents.md)。

## 第一次运行

在可信的电脑或服务器上使用 Node.js 22+。SSH 模式另外需要 Git 2.37+ 和已配置的 GitHub SSH 只读访问。以下命令在项目根目录执行。

```sh
npm ci --ignore-scripts
npm run team -- sample
# 全新安装时复制一次，已有配置请直接编辑
cp -n .env.example .env
chmod 600 .env
```

选一种数据源写入本机 `.env`。系统环境变量比文件优先。每个实例绑定一组仓库和一个群，最多 12 个仓库。请按相同的数据可见范围分组。

| 来源 | 配置示例 | 可以看到什么 |
| --- | --- | --- |
| GitHub SSH | `GITHUB_MODE=ssh` 和 `GITHUB_REPOS=demo-shop/catalog,demo-shop/mobile` | 每次刷新重新选最近 14 天活跃的分支，含仍在开发的主分支。只读提交，无需 API token。无法判断 PR、评审、CI |
| GitHub REST | `GITHUB_MODE=api` 和 `GITHUB_REPOS=demo-shop/catalog@main+dev,demo-shop/mobile` | 每仓最多指定 5 个提交分支，未指定则为默认分支。PR、评审和检查覆盖整个仓库。私有仓库使用本机的 `GITHUB_TOKEN` |
| 本机快照 | `GITHUB_MODE=local`、`GITHUB_REPOS=demo-shop/catalog@dev` 和 `GITHUB_LOCAL_DIR=/path/to/catalog` | 单仓离线，优先读取 origin 的本机跟踪分支，可能陈旧或包含未推送提交。仅支持 preview 和 report |

REST 使用已选仓库的只读令牌，按需要开通 [Contents](https://docs.github.com/en/rest/commits/commits#list-commits)、[Pull requests](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests) 和 [Checks](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference) 读取权限。不要把令牌、聊天内容或工作报告粘贴到公开 issue、日志或示例中。

```sh
npm run team -- preview today
npm run team -- preview yesterday alex
npm run team -- preview week
npm run team -- report
```

打开本机 `local/report.html`，按人和仓库筛选全部已采集提交，右侧核对群里能看到的文字。页面是快照，再次执行 report 即刷新。SSH 一次刷新生成三个时段，REST 分时段查询，消耗更多配额。报告可能包含未公开项目名和人员信息，请只保存在获准设备上。

## 从零创建国际版 Lark 机器人

1. 运行 `npm run team -- pilot`，在终端打开[官方一次性链接](https://open.larksuite.com/document/mcp_open_tools/integrating-agents-with-feishu/overview?lang=en-US)，用团队 Lark 身份确认创建。链接限时，请勿分享。程序请求[五项权限](lark-api.md)及群内 @ 事件。若确认页出现更广的权限，请停止并用[手动应用方案](lark-events.md)。
2. 凭据自动保存到仅当前用户可读的 `local/lark.json`。程序创建 **OpenTeamLoop · Pilot**，校验群主是授权人、群为内部私有、成员只有一位用户和一个机器人，再启动长连接。无需公网回调。此模式禁用定时推送。只想创建和验群时运行 `npm run team -- setup`。
3. 在测试群里真正选中并 @ 机器人，先发 `help`，再发 `今天`、`昨天 alex`、`近7天 作者 张三`。与本机预览对照。若没有回复，检查是否已启用机器人、应用可用范围、事件订阅、应用审核与网络。只有收到真实回复才算联调成功。
4. 关闭测试进程后，把机器人加入经过授权的内部私有项目群。运行 `npm run team -- bind`，由刚才的授权人在目标群 @ 机器人并附上终端里的一次性短码。5 分钟内有效，程序只保存匹配的群 ID。已有团队绑定不会被覆盖。测试群增加成员后将拒绝测试模式投递。
5. 运行 `npm run team -- doctor` 只读检查仓库、机器人身份和群属性，随后 `npm run team -- serve` 启用群内问答。再次在项目群验证。需让进程持续运行。停止时按 Ctrl+C。

已有自建应用或中国大陆飞书用户按[手动方案](lark-events.md)设置。显式 `LARK_CHAT_ID` 优先于绑定文件，显式 App ID 或 Secret 会切到手动模式。手动模式可以显式配置群 ID，也可以在本机运行 `npm run team -- bind`，由目标群的群主在群内 @ 机器人并输入本机生成的一次性短码。手工绑定需要同时验证操作人拥有本机短码和目标群群主身份。不要让多个进程监听同一个应用。若要换群，先停服务，复核成员，再将 `local/team.json` 移至安全备份并重新绑定。

**谁能看到日报**　`LARK_ALLOWED_USERS=ou_1,ou_2` 限制谁可以提问。留空允许项目群所有人提问。回复在整个群里可见，群内的机器人也可能收到。先确认每位成员有权查看所有仓库的摘要。群成员变更后需要重新评估。消息默认包含经过过滤的标题，`TEAM_COMPACT=true` 隐藏标题，仍会显示人名、仓库、分支和编号。过滤无法识别所有机密。群消息不含 PR 正文、补丁或源文件内容。

## 日报、数据口径与运维

- 默认只按需回复。若群已同意每天推送，在 `.env` 设置 `LARK_DAILY_AT=09:00` 与 `TEAM_TIME_ZONE=Asia/Shanghai`，重启 serve。每天发送前一自然日，含周末。当日到点后启动会补发一次，跨日不补历史。清空时间并重启即可关闭。近 7 天含今天和之前六个自然日。
- 单次主动发送需执行 `npm run team -- send yesterday --confirm`。**会在目标群发消息。** 同一时段的手动命令在每个固定五分钟区间内去重，与定时推送相互独立。
- 一台主机、一个进程、持久化的本地 POSIX 文件系统。请保护 `.env` 和 `local/`。容器重建时保留挂载目录。重放保护存放在 `local/receipts/`，默认 8 天。线上服务使用非特权用户和进程管理器。电脑睡眠或断网时无法实时接收。失败重启后检查群内实际消息。
- 只读预检失败的日报 5 分钟后重试。开始投递后即保留记录，发送超时或崩溃可能漏发，先核对群历史再决定是否手动补发。事件快速 ACK 后异步处理，异常中断时可能丢失已确认的提问。缓存按时段共享 2 分钟。每分钟每人最多 5 条、群内总共 20 条，超出后静默忽略。
- 提交用提交者时间过滤，按作者署名归类，同仓库相同 SHA 只算一次。别名可能拆分，同名也可能合并。SSH 使用 `--filter=tree:0` 和 150 层浅历史，不检出文件，缓存的 Git 提交对象仍含原始消息、姓名和邮箱，必须保密。按报告结束时间倒推 14 天选最新 64 个非归档分支，跳过 archive / archived 前缀。仓库清单固定，新仓库需加入配置。提交数不能衡量绩效，合并也无法证明部署成功。
- REST 每仓最多 30 次查询，列表每项最多 3 页、每页 100 条，最多查询 15 个 PR 的评审与 5 个 PR 的文件和检查。PR 的更新时间不能归为作者的活动，当前 API 无法还原所有历史快照。单条群消息最多 3,500 UTF-8 字节，截断会提示。权限不足、失败或范围限制会标记覆盖缺口。
- 授权中断若留下 `local/.lark-register.pending`，先确认没有其他进程在授权，检查是否已创建应用。文件可能含凭据，妥善备份后再恢复。已有 `local/lark.json` 会复用，程序不会覆盖它。

## English quick start

Install Node 22+ and run `npm ci --ignore-scripts`. Create a private `.env` from [.env.example](../.env.example). Choose SSH for commit metadata across active branches, or REST for explicit branches plus repository-wide PRs, reviews and checks. Run `npm run team -- report` to review the local snapshot. Avoid publishing this file.

Run `npm run team -- pilot` to register a new international Lark app and test mentions in an owner-only chat. Verify the five [requested permissions](lark-api.md) on the consent screen. Use the [manual setup](lark-events.md) for an existing app or Feishu. Stop the pilot, add the bot to an approved private internal chat, and run `npm run team -- bind` as the registering owner. Follow the one-time challenge in that chat. Run `npm run team -- doctor` and then `npm run team -- serve` on one always-on host. Ask the bot `today`, `yesterday alex` or `week`. Replies are in Chinese. **All chat members can read a response** even if a sender allowlist is configured. Daily delivery is off until configured. Keep the private local volume across restarts.
