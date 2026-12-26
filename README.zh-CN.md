# Double Take

[English](./README.md) | [Russian](./README.ru.md) | [Simplified Chinese](./README.zh-CN.md) | [Spanish](./README.es.md)

英文 `README.md` 是权威版本；本文件是它的译文。

一个为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供的安静、**仅面向人类**的第二意见观察器。

独立的评审模型会读取每个已完成的根回合，并在人类可能遗漏重要内容时在输入框上方显示一张可关闭的便笺卡片；任何内容都不会进入智能体的上下文。

其思路仿照 Claude Code 的 *You Should Know*。版本 `0.9.1`，MIT。深层契约见 [docs/reference.md](./docs/reference.md)。

## 它做什么

当一个已完成的根回合符合条件时，宿主最多启动一个不带工具的评审任务。如果请求被重试或在配额暂停后恢复，该任务可能会进行多次模型调用。除非发现实质性内容，评审者保持沉默。

它运行在五种模式之一：`Relaxed`（仅严重问题）、`Balanced`（默认）、`Strict`、`Paranoid` 或 `Custom`（使用自定义提示词）。参见[门控](./docs/reference.md#gates)、[模式与提示词](./docs/reference.md#modes-and-prompts)以及[裁决契约](./docs/reference.md#verdict-contract)。

## 仅面向人类的不变量

插件无法与智能体对话：没有 steer、inject、follow-up、inbox、wake-up 或会话日志写入，也不会更改主模型的上下文。

便笺存放在宿主内存中。只有浏览器通过经过身份验证的 `/api/dsh-double-take/*` 路由读取便笺和本地指标，包括只读的 `GET`/`HEAD /api/dsh-double-take/metrics` 路由（[本地指标](./docs/reference.md#local-metrics)、[状态与自检路由](./docs/reference.md#status-and-self-check-routes)）。一个源码级测试（`test/invariant.test.js`）守护这条边界。

## 从 GitHub 安装

宿主端和浏览器端两部分都是提交在仓库中的 `lib/*.js`，由 `src/` 构建，因此安装不需要源码构建，也不会运行 `prepare` 或 `install` 钩子。请安装不可变的发布 ref：

```sh
dsh plugin --profile <profile> add github:PipaGs/dsh-double-take#v0.9.1
```

固定 ref 会保留安装归属；请在 Desktop 的 **Add plugin** 对话框中输入同一地址。此捆绑包让路由保持自动：插件会在第一个符合条件的回合发现一条 DeepSeek 路由和一个稳定的聊天模型，如果没有路由则保持沉默。

重启宿主，或让 HMR 重新加载该配置档案。要切换到更晚的发布，请安装其标签；要重新安装同一版本，请先移除插件。详情见[安装归属与路由发现](./docs/reference.md#install-attribution-and-route-discovery)。

### 配置

在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中为 Double Take 放置一行。

`provider` 和 `model` 都默认采用 DeepSeek 的**自动**发现。同时设置两者会固定确切的组合；只设置一个会固定那一半；把任意一个设为空字符串会禁用评审者。

补丁会替换整行配置，因此请重新写出每个想保留的键。

```yaml
- id: double-take
  name: dsh-double-take
  config:
    provider: deepseek-official
    model: deepseek-flash
    minDeltaChars: 1200
    cooldownTurns: 5
    maxReviewerCallsPerHour: 8
```

只有配置档案中可用的路由才能工作；声明模型并不会让它可用。设置卡片涵盖其余字段。完整字段说明见[评审者配置字段](./docs/reference.md#reviewer-config-fields)。

### 从 You Should Know 升级（手动迁移）

> **警告：** 安装新包之前先移除旧包。新的 `OWNER_KEY` 不认识旧插件，所以两个评审者可能同时运行。

1. 移除旧包：

   ```sh
   dsh plugin --profile <profile> remove dsh-you-should-know
   ```

2. 在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中编辑现有的 `you-should-know` 行。
   把 `id: you-should-know` -> `id: double-take` 和 `name: dsh-you-should-know` -> `name: dsh-double-take`。

   在同一行中保留整个 `config` 块，包括 `topicMemory` 和更新元数据。
   不要添加新行。

   迁移后的行必须同时带有 `id: double-take` 和 `name: dsh-double-take`，即使旧行省略了 `name`。

3. 用上方 **从 GitHub 安装** 一节中固定的 add 命令安装新包。
4. 重启 DSH 宿主或重新加载配置档案，然后刷新浏览器页面。

如果第 2 步在重启之前完成，同一份配置会按新的行 id 读取，因此保存的值和主题记忆都能保留。没有自动迁移，没有迁移工具，也不会回退到旧的行 id；在旧包之上安装并不算迁移。

## 使用 Double Take

便笺卡片位于输入框上方。**Add to chat** 会写入草稿，但从不发送。**Dismiss**、**Knew it**、**Thanks** 和 **Explain** 用于处理或解释便笺；**History** 列出已存储的便笺。**Critical only** 会隐藏非严重便笺。

设置卡片包含 **Local metrics** 和诊断；会话标题栏显示当前生效的路由、待处理数量，以及仅在本次会话有效的模型和模式覆盖，配额暂停后还有 **resume**。没有便笺也没有历史时，该槽位保持为空。插件会检查更新，但从不安装更新。详情见[Web UI 详情](./docs/reference.md#web-ui-details)、[自适应节奏](./docs/reference.md#adaptive-cadence)、[更新检查器](./docs/reference.md#update-checker)。

## 本地指标与隐私

Double Take 会在本设备上此配置档案设置行中的此插件 `localMetrics` 字段里保存始终开启的本地指标；它不是全设备范围的。这些指标聚合评审、Explain、便笺和反应次数、token 类别以及提供方的流式输出时间。
`localMetrics` 和 `topicMemory` 是持久字段；便笺、忽略、Explain 结果和历史记录会随会话重置。
`topicMemory` 存储从你通过 **Knew it** 确认的便笺重建出的规范化 token。这些 token 可能揭示已确认便笺的正文：拼接这些 token 可以复现规范化后的正文；当短便笺或 CJK 文本归一化为单个 token 时，这个 token 本身就是整个规范化正文。
`localMetrics` 不存储便笺文本、源路径、摘录、提示词或对话，也不发送任何内容作为遥测。界面不宣称节省 token、节省时间或金钱；npm 下载量和 GitHub 计数器并不是安装量。

评审者只接收有界摘录和证据胶囊：没有系统提示词、项目指令、工具定义或附件。便笺从不进入转录文本，路由使用浏览器会话。详情见[本地指标](./docs/reference.md#local-metrics)、[限制](./docs/reference.md#limitations)。

## 限制

- 便笺、忽略、Explain 结果和历史记录都在内存中；只有 `topicMemory` 和 `localMetrics` 能在重启后保留。
- 轮询不是推送：一条便笺最多可能需要一个间隔才会出现。
- 没有 CLI 或无头投递。
- 评审者的便笺是模型输出，不是已验证的事实。
- 会话 cookie 是访问边界；请让服务器保持在 loopback 上。
- 界面和公开文本仅使用英文；文档有翻译。

完整列表见[限制](./docs/reference.md#limitations)。

## 开发

`src/*.ts` 是 TypeScript `7.0.2` 的权威来源，`lib/*.js` 是其提交的输出。任何源码编辑后都请运行 `npm run build`；安装包发布的是已提交文件，从不编译它们。

```sh
npm run check
npm test
npm run smoke:local
```

测试套件在[测试覆盖](./docs/reference.md#test-coverage)中描述；门控机制见[开发与门控](./docs/reference.md#development-and-gates)。

## 文档

深层契约、路由和内部实现都在 [docs/reference.md](./docs/reference.md) 中，包括[本地指标](./docs/reference.md#local-metrics)和[状态与自检路由](./docs/reference.md#status-and-self-check-routes)。带版本的上游基线在 [docs/upstream/README.md](./docs/upstream/README.md)。

## 相关工作

[omdsh-dev/dsh-advisor](https://github.com/omdsh-dev/dsh-advisor) 会把第二个模型的便笺注入主智能体，让智能体能够据此行动。Double Take 仅面向人类：它的便笺从不进入转录文本或模型上下文。

## 许可证

MIT。见 [LICENSE](./LICENSE)。

## 仓库规则

面向仓库的文字遵循项目的[仓库规则](./AGENTS.md)，包括仅英文规则。所有者允许这三个翻译版 README 文件作为唯一的非英文仓库文字。
