# OpenTeamLoop

**同一件事，跨聊天、会议和代码仓库沿用一个编号。** 产品和工程两个 Agent 并行查证，第三个 Agent 检查矛盾和依据，由人决定下一步。

[English](README.md) · [产品设计和首版验收](docs/product.zh-CN.md) · [MIT 许可](LICENSE)

## 用 GitHub 和 Lark 跑团队日报

在一个已授权的 Lark 私有群里 @ 机器人问「今天谁做了什么」「昨天 alex」「近7天」。日报按人归纳提交和可核实的 PR 活动，附 GitHub 证据。团队可以先在本机查看三个时段，再接入群聊。

```sh
npm ci --ignore-scripts
npm run team -- sample
cp -n .env.example .env
chmod 600 .env
# 在 .env 配置 GITHUB_MODE 与 GITHUB_REPOS
npm run team -- report
```

打开本机 `local/report.html` 筛选成员和仓库。SSH 模式自动跟踪活跃分支，REST 模式可查评审、PR 和 CI。新建国际版 Lark 应用可运行 `npm run team -- pilot`，先在仅本人和机器人的私有群里验证。正式群接入、自动日报和部署见[团队接入指南](docs/team.md)。混合模式自动发现活跃分支，再通过 GitHub API 核实账号和 PR 状态。可用 `npm run team -- github-connect LOGIN` 接入只读令牌。定时推送和 Codex 模型分析默认关闭。开启前请核对[数据范围和模型服务](docs/team.md#可选的-codex-研发日报)。

## 先体验一次决策

虚构案例 LOOP-17 中，同一商品在列表页标注 30 天退货，详情页标注 14 天。会上有人先提议立即修改，随后改口“只查不改”。另一名同事又撤回了“可能已经上线”的判断。系统应保留两处证据，等待负责人确认哪条规则有效。

在本地打开 [public/index.html](public/index.html) 即可体验。可以保持只读，也可以模拟授权、夜间执行、撤回和独立验收。在“交接单”页可以编辑自己的任务，下载一份尚未批准的 JSON。工作台的费用、群聊和补丁都是模拟数据，刷新后重置。

也可以通过 Node.js 22 或以上版本运行。静态演示可以直接打开，完整测试和 Lark 功能需要安装依赖。

```sh
git clone https://github.com/peter-jim/openteamloop.git
cd openteamloop
npm ci --ignore-scripts
npm test
npm start
```

访问 [本地工作台](http://127.0.0.1:4317)。不需要密钥或登录。

## 今天可以实际使用的工具

| 需要解决什么 | 命令和边界 |
| --- | --- |
| 多个渠道重复提及同一任务 | [整理事件](docs/inbox.md) · `node src/inbox.mjs examples/events.json`。示例的 10 条投递保留 5 条有效记录，按任务号归并，排除重复、过期、撤回和私密内容 |
| 多个 Agent 交叉核实 | [证据分析](docs/agents.md) · `node src/agents.mjs examples/evidence.json`。默认预览。只有加上 `--run` 并配置模型才会发起请求，最多三次 |
| 查看仓库的工作变化 | [GitHub 日报](docs/github.md) · `node src/github.mjs OWNER/REPO --hours 24`。显式联网，只读查询最近更新的 PR、评审、文件变化和检查结果，标注覆盖缺口 |
| 交给任务系统 | [Paperclip 交接](docs/paperclip.md) · `node src/paperclip.mjs examples/handoff.json`。默认预览。需人工批准、提供凭据并显式指定 `--apply` 才能新建一条未指派的待办 |

使用 `node src/inbox.mjs examples/events.json --evidence LOOP-17` 导出带有未审标记的证据。先确认准确性、分享范围和模型服务，再在副本中确认可分享。不要将私聊、原始代码片段或密钥直接发给模型。每次导出的证据编号只在该份快照内有效。

Lark 问答和定时日报需要单独启动服务。跨渠道任务归并使用规范化样例输入，实时入会、隔离分支写代码和分发实验属于后续计划。请将工作数据放在 Git 已忽略的 `local/` 目录，提交前运行 `node --test`。
