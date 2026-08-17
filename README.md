# dsh-task-orchestrator

DSH 插件：Codex 风格的**任务编排**。设置好任务名称、提示词和调度规则后，插件会在到期时间自动新建一个 DSH 会话，让 agent 执行该提示词，并记录每次运行结果。

## 功能

- **定时自动任务**：支持 5 字段 cron 表达式（分 时 日 月 周），以及 `@hourly`、`@daily`、`@weekly`、`@monthly`、`@every 5m` / `@every 1h` / `@every 1d` 快捷写法。
- **固定间隔任务**：`every_minutes`（至少 5 分钟）从创建时间对齐。
- **时区感知**：cron 按 IANA 时区计算下一次运行时间（如 `Asia/Shanghai`）。
- **新会话执行**：每次运行都通过 `ctx.agents.create` 创建独立 DSH 会话，执行完成落盘后释放。
- **模型工具**：`task_orchestrator_create` / `list` / `update` / `delete` / `run` / `runs`，可直接在对话里创建和管理任务。
- **设置页 UI**：在 DSH 设置页新增「任务编排」区块；同时仿 Codex 在会话视图顶部（对话/轨迹旁）注册一个「已安排」视图入口，点击直接进入任务查看、创建、编辑、暂停、立即运行和删除。每个任务行右侧都有一个「⋯」操作按钮，点击弹出竖排操作菜单（立即运行 / 暂停 / 删除），删除会先弹确认框。
- **模型下拉**：创建/编辑任务时，provider 与模型自动读取当前 desktop 可读的模型目录（`llm.models`），无需手动输入。
- **HTTP API**：`/api/task-orchestrator/*`（仅接受 loopback 请求），供客户端 UI 使用。

## 安装

```sh
dsh plugin --profile desktop add /path/to/dsh-task-orchestrator
```

安装后重启 DSH（或重新加载插件）。插件会注册到 desktop profile 的 bundle 栈中。CLI 会把本地路径安装为 link 依赖，请保留该目录。

## 使用

### 对话中创建任务

```text
帮我创建一个每天早上 9 点（Asia/Shanghai）运行的任务，名称“每日测试”，
提示词是“运行 pnpm test，把失败用例整理成报告”，运行目录 /Users/me/project
```

模型会调用：

```json
{
  "name": "每日测试",
  "prompt": "运行 pnpm test，把失败用例整理成报告",
  "cron": "0 9 * * *",
  "time_zone": "Asia/Shanghai",
  "cwd": "/Users/me/project"
}
```

### 设置页

DSH 设置 → 任务编排，可图形化管理任务；也可以直接点击会话视图顶部（对话/轨迹旁）的「已安排」进入同一个管理界面。

## 存储

任务和运行记录保存在 `$DSH_HOME/storages/dsh-task-orchestrator/tasks.json`。

## 限制

- 任务只在 DSH 应用运行期间触发；应用未启动时不会补跑错过的 cron（固定间隔任务最多补跑最近一次）。
- cron 调度精度为分钟。
- DST 夏令时缺口内的时间会被跳过；重叠时间取算法确定的其中一个时点。
- 删除任务会同时删除其运行记录。

## 开发

包体是纯 JS ESM（无构建步骤）：

- `lib/index.js` — 宿主插件：任务存储、调度器、agent 运行器、模型工具、HTTP API。
- `lib/client.js` — 浏览器端设置页 UI（`window.__ModuleLoader__` 格式）。
