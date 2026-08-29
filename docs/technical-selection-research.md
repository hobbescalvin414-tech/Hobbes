# Hobbes 技术选型调研

> 状态：Proposed（技术调研，不改变现有产品定义）  
> 调研日期：2026-08-29  
> 范围：桌面端 MVP、编辑器内核、本地数据与版本、AI 工作流、隐私与可靠性  
> 结论置信度：架构方向高；中文 IME、超长章节性能、锚点恢复率和模型效果仍需 Spike 实测

> 实现约束补充（2026-08-29）：持久 `annotation` 仅承载作者拥有的 `author-intent` 与 `author-note`。下文提到的 AI 批注/推断应理解为 AI 私有、可丢弃的候选或派生理解，不得直接持久化为用户可见标签；只有作者明确确认后才能转成作者产物。

## 1. 执行摘要

Hobbes 的技术中心不应是聊天，而应是一个可追溯、可校正、以正文为中心的本地写作系统。系统内部需要一个类似 coding agent 的通用 Agent Core，以便模型能够主动寻找所需上下文；用户可见交互仍应服务于既有产品闭环：

```text
理解正文 → 准确回应 → 聚焦关键选择 → 与作者对齐
        → 沉淀创作意图 → 安静退场
```

### 推荐方案

- 桌面框架：**Electron + React + TypeScript + Vite**。沿用 MiniCode 已验证的主进程、preload、renderer 分层和打包经验，但不复用 Java sidecar。
- 编辑器：**Tiptap 3，底层直接使用 ProseMirror transaction / mapping / decoration 能力**。自行实现 Hobbes 批注与 AI decoration，不购买或绑定 Tiptap Comments/AI 服务。
- 数据：**SQLite 是项目事实的主存储**；正文以带 `schema_version` 的 ProseMirror JSON 保存；附件是文件；Markdown、HTML、DOCX 都只是导入导出格式。
- SQLite 接入：Electron 主进程或 utility process 内使用 **better-sqlite3 + 显式 SQL migration**。renderer 不直接访问数据库或文件系统。
- 版本：组合使用 **编辑器内 undo/redo + 短期 edit batch + 周期/语义快照 + 显式轻量分支**。不把 Git、CRDT 或无限操作日志当作产品版本模型。
- AI：使用 **通用 Agent Core + 任务 Profile + 严格结构化输出**。不同任务组装不同 prompt、工具、预算、完成条件和持久化策略；通过 Hobbes 自有 `ModelGateway` 包裹 Vercel AI SDK Core/官方 Provider SDK。一次“Stuck?”的用户可见交流默认保持简短，但内部允许 Agent 在预算内多步读取和检索。
- 长期理解：把作者意图、正文证据、读者当前理解、AI 推断分层保存；对变更块做增量失效和重算。摘要是派生缓存，不是真相源。
- 隐私：编辑、版本、搜索、理解缓存默认本地；云模型调用必须显示发送范围，Provider 策略逐项声明。密钥进入 OS 凭据存储，不进入项目文件或 SQLite 明文。

### 备选方案

- 编辑器备选：**Lexical**。如果 Spike 证明它在目标机器上的中文 IME、超长章节和 React 交互显著更稳，且自定义 comment mark 的锚点恢复达到门槛，可替换 Tiptap。
- 桌面备选：**Tauri 2 + React**。若安装包体、常驻内存或企业安全审查成为发布门槛，再投入 Rust 工程化成本迁移桌面壳；领域层与 renderer 应保持可迁移。
- 编辑器低层备选：**直接使用 ProseMirror**。仅当 Tiptap 的扩展封装妨碍锚点、事务或输入法控制时采用。

### 明确拒绝

- 不以 Novel 作为编辑器内核：它是基于 Tiptap 的产品型 starter，不是更稳定的抽象层，最近 npm 发布和仓库 push 均停留在 2025-01。
- 不以 Milkdown 的 Markdown 作为 canonical model：Markdown 无法无损承载范围批注、AI provenance、读者认知和分支元数据；Milkdown 还增加了 remark ↔ ProseMirror 的转换层。
- 不以 Slate 作为 MVP 主选：官方仍明确标注 beta、API 可能继续破坏性变化，高级能力依赖应用自行维护。
- 不购买 Tiptap Comments/AI Toolkit 作为产品基础：Comments 需要 Start 计划、Document server 和私有 registry，AI Toolkit 是付费 add-on；这会把 local-first、数据模型和成本边界交给外部服务。
- 不原样迁移 MiniCode 的 Java AgentLoop、固定 32-step 策略、聊天 transcript 压缩和 Markdown Memory；复用 Agent Core 的循环、工具编排、取消、预算和事件协议思想，并围绕作品理解重新实现。
- MVP 不引入 CRDT、向量数据库、微服务、Git 仓库或服务端会话状态。

## 2. 从产品文档推导出的硬约束

本调研完整阅读了 `docs/` 下现有六份产品文档。以下不是新产品定义，而是技术选型必须满足的约束：

1. **正文优先**：打开项目立即进入正文；AI UI 必须是附属层，不能让聊天时间线成为首页或事实源。
2. **用户交互短而有界**：`Stuck?` 的默认可见路径约两轮；内部 Agent 可以多步检索，但必须有任务级工具白名单、时间、步数、token 和费用上限。
3. **先证明理解，再给建议**：模型输出必须携带正文证据和不确定性，不能只返回一段自由文本。
4. **沉淀的是意图，不是聊天**：成功结果应事务性地转为作者批注、AI 批注或灵感卡片；原始对话可短期保留，但不承担长期记忆职责。
5. **真相有层级**：作者明确意图 > 正文事实 > AI 推断；“读者在某阅读位置知道什么”还要与作者隐藏真相分离。
6. **AI 文字可追溯**：任何生成或受 AI 影响的正文都必须能回答“由谁、何时、基于什么、用哪个模型和 prompt 产生”。
7. **允许安静失败**：离线、Provider 超时或后台分析失败不能阻止写作、保存、版本恢复和导出。

因此，编辑器位置映射、本地事务、结构化模型输出和证据链，比通用聊天、工具生态或实时协作更重要。

## 3. 文本编辑器内核

### 3.1 候选比较

评分为针对 Hobbes MVP 的相对判断，5 为最匹配。活跃度数据取自 GitHub API 与 npm registry，时间点为 2026-08-29；ProseMirror 的 GitHub core 仓库归档是因为项目迁移到自托管 Forgejo，并非停止维护。

| 候选 | 批注/锚点与 AI decoration | 中文长篇与章节 | 历史/变换 | 导入导出 | 成熟度与许可 | MVP 速度 | 结论 |
|---|---:|---:|---:|---:|---:|---:|---|
| Tiptap 3 / ProseMirror | 5 | 4 | 5 | 4 | 5 | 5 | **首选** |
| 直接 ProseMirror | 5 | 4 | 5 | 4 | 5 | 2 | 低层备选 |
| Lexical | 4 | 5 | 4 | 4 | 5 | 4 | **首要备选** |
| Milkdown | 4 | 4 | 4 | 5（Markdown） | 4 | 3 | 不选作 canonical editor |
| Slate | 3 | 3 | 3 | 3 | 3 | 3 | 拒绝用于 MVP |
| Novel | 3 | 3 | 3 | 3 | 2 | 4（demo）/2（产品） | 拒绝作为内核 |

活跃度快照：

| 项目 / npm 包 | 最新版本 | 最新发布或 push | GitHub stars | 许可证 | 备注 |
|---|---:|---:|---:|---|---|
| Tiptap / `@tiptap/core` | 3.30.5 | 2026-08-26 / 2026-08-28 | 38.2k | MIT（core） | 付费扩展另算 |
| ProseMirror / `prosemirror-state` | 1.4.4 | 2025-10-23；新代码站 2026-07 活跃 | 历史 GitHub 8.7k | MIT | GitHub 已迁移归档 |
| Lexical / `lexical` | 0.49.0 | 2026-07-30 / 2026-08-28 | 23.8k | MIT | 官方 React binding |
| Milkdown / `@milkdown/core` | 7.22.1 | 2026-08-12 / 2026-08-29 | 11.9k | MIT | ProseMirror + remark |
| Slate / `slate` | 0.126.2 | 2026-08-08 / 2026-08-26 | 31.8k | MIT | README 仍称 beta |
| Novel / `novel` | 1.0.2 | 2025-01-18 | 16.4k | Apache-2.0 | Tiptap starter |

Stars 只用于判断生态可见度，不作为质量排序依据。

### 3.2 为什么选 Tiptap/ProseMirror

ProseMirror 的文档模型、transaction、StepMap/Mapping 和 decoration 与 Hobbes 的问题高度同构：编辑发生后，批注范围需要随变换移动；当范围被删除时，需要明确识别失效，而不是悄悄指向错误文本。Tiptap 在它之上提供 React 集成、扩展机制和较快的 UI 开发速度，同时允许在关键处下沉到 ProseMirror API。

建议做法：

- 一章对应一个独立 ProseMirror document；目录、章节排序和跨章理解属于应用层。不要把整部长篇常驻在单个 `contenteditable` 中。
- 正文的 canonical representation 是 Tiptap/ProseMirror JSON，并记录 `editor_schema_version`；HTML/Markdown 仅为派生格式。
- 作者批注、AI 批注和 AI 高亮不是同一概念：批注是持久领域对象；高亮是由批注、分析结果计算出的 decoration。
- 自定义 `author_intent`、`ai_generated` 等 mark/node 只在确有正文内语义时使用；不要把侧栏内容塞入文档树。
- Tiptap 官方建议持久化 JSON；这与 schema migration、结构化 diff 和导出适配更一致。

### 3.3 文本锚点设计

仅保存 `{from, to}` 不够，因为位置属于某个文档版本。仅保存选中文字也不够，因为重复句子会歧义。推荐保存复合锚点：

```text
TextAnchor
  anchor_id
  chapter_id
  base_revision_id
  start_pos / end_pos              # 基准版本中的 ProseMirror position
  start_assoc / end_assoc          # 边界插入时向前或向后吸附
  start_block_id / end_block_id    # 稳定段落/块 ID
  exact_quote
  prefix_quote / suffix_quote
  state: attached | ambiguous | orphaned
```

恢复顺序：

1. 当前编辑会话内，通过每个 transaction 的 mapping 更新位置。
2. 重开后，从 `base_revision_id` 回放尚未压缩的 edit batch，映射到当前版本。
3. 若历史已压缩，先按稳定块 ID 定位，再用 exact/prefix/suffix 做唯一匹配。
4. 不能唯一恢复时标记 `ambiguous` 或 `orphaned`，保留原引文并让作者重挂；绝不静默猜测。

这套设计比把批注正文直接做成 mark 更稳：mark 可以负责视觉选区，但领域对象、讨论状态、作者/AI 身份、provenance 和失效状态仍在 SQLite。

### 3.4 为什么不是其他候选

- **Lexical**：性能、不可变 EditorState、React 集成和官方 comment 示例都很强，是可信备选。但其 `NodeKey` 官方定义为 ephemeral、不会序列化，持久锚点仍需自建稳定 ID 与 quote fallback；ProseMirror 的位置映射与 step 语义更直接符合本项目。
- **Milkdown**：适合 Markdown-first 编辑体验，但 Hobbes 的隐藏作者意图、范围评论、AI provenance 和分支信息无法自然、无损地落在普通 Markdown 中。最终仍需理解 ProseMirror，额外抽象收益有限。
- **Slate**：自由度高，但官方仍声明 beta、API 尚未最终稳定；Hobbes 不应把 IME、history、normalization 和复杂范围维护风险都留给产品团队。
- **Novel**：它本身建立在 Tiptap 上，且包含 Next.js/Vercel/OpenAI 的产品假设。借鉴 slash menu 和 AI UX 可以，作为核心依赖会增加耦合且没有提供更强的编辑器保证。

### 3.5 导入导出边界

- MVP 必须：纯文本、Markdown 导入；纯文本、Markdown、HTML 导出。
- 建议支持：DOCX 作为独立 adapter 和后续验证项，不承诺首版样式无损。
- 所有导入先生成 `ImportReport`：丢失的样式、评论、脚注、图片和无法识别结构必须可见。
- 所有导出都从 canonical JSON 生成；不要用 HTML 反向解析来保存正文。
- Hobbes 批注和意图在通用格式中无法表达时，导出伴随 `project-metadata.json` 或 Hobbes project bundle，而不是隐式丢弃。

## 4. Electron 与 Tauri

| 维度 | Electron | Tauri 2 |
|---|---|---|
| 当前团队经验 | MiniCode 已有可工作的 Electron + React、IPC、打包路径 | 需要补 Rust、capability、plugin 和多 WebView 差异 |
| 开发速度 | **高** | 中 |
| Web 行为一致性 | 自带 Chromium，跨平台一致 | 使用 OS WebView，平台差异更大 |
| 包体/基础内存 | 较大 | **明显更小**；官方称最小应用可低于 600 KB |
| SQLite | Node 原生模块成熟，但需处理 Electron ABI/打包 | 官方 SQL plugin 支持 SQLite 和事务 migration |
| 本地文件/系统 API | Node/Electron 生态成熟 | capability 权限模型更细，Rust command 边界清晰 |
| 安全 | 能做好，但必须严格收窄 renderer 权限和 IPC | 默认能力更小，仍需正确配置 capability/plugin |
| 打包风险 | 已有经验；原生模块需多平台 rebuild/sign/notarize | Rust toolchain、WebView2/Linux 依赖和插件版本增加首发变量 |

**决策：MVP 选 Electron。** Hobbes 当前最大风险是核心体验能否成立，不是安装包是否最小。已有 MiniCode 经验能直接降低 1–2 周 Spike 的桌面壳、IPC 和打包成本；Chromium 一致性也有利于中文 IME 与编辑器行为复现。

安全基线：

- renderer 只加载打包后的本地内容；禁止远程页面进入主窗口。
- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。
- preload 只暴露窄、带 schema 校验的领域命令；不暴露原始 `ipcRenderer`、任意路径或 SQL。
- 主进程验证每个 IPC sender、路径和 payload；文件选择由系统 dialog 返回 capability token。
- 设置 CSP，限制导航、新窗口和外部链接协议。
- 数据库、备份、模型网络请求放在主进程服务或 utility process；大规模分析不阻塞 renderer。

Tauri 保持为架构级备选：renderer 不依赖 Electron API，领域命令经 `DesktopBridge` 接口调用。若后续真实测量显示 Electron 的下载、内存或安全审批阻碍分发，再迁移壳，而不是现在同时维护两套。

## 5. MiniCode 只读考察

考察目录：`/Users/bytedance/minicode4j-main`，未作修改。

### 5.1 值得复用的模式

| MiniCode 机制 | 证据 | Hobbes 用法 |
|---|---|---|
| Electron 安全分层 | `frontend/desktop/electron/main.cjs` 使用隔离、禁 Node、sandbox；`preload.cjs` 暴露窄 API | 复用结构与安全 checklist，不复制业务 API |
| 明确的 UI command/event 协议 | `src/protocol.ts` 用 discriminated union；后端逐行 JSON 事件 | 改造成 versioned domain event；渲染层不感知 Provider |
| 后台进程生命周期 | Electron 主进程启动/停止 Java 子进程并转发事件 | 改用 utility process/worker 承载 AI 和索引任务；保留取消与崩溃隔离思想 |
| append-only 与尾部修复 | `SessionStore.append` 加锁、repair incomplete tail、`force(true)` | 用于短期 edit journal 和 workflow audit，不作为正文主库 |
| 原子 Memory 写入 | `ProjectMemoryStore` 做路径限制、CAS、防 symlink、临时文件原子替换 | 复用安全写入、冲突检测思想到导出与附件 |
| Provider 错误归一化 | OpenAI/Anthropic adapter 都统一 retry、usage、错误 | 抽象成 capability-aware `ModelGateway` |
| `store: false` | OpenAI adapter 显式关闭 Responses 存储 | 作为 OpenAI 默认请求参数，但不能把它宣传为零保留 |
| 上下文预算可观察 | context stats、warning、usage stale | 改造成按 workflow 的预算、延迟和成本记录 |

### 5.2 不应迁移的部分

1. **Java sidecar**：Hobbes 当前没有 JVM 资产；它增加安装体积、启动、签名和进程协议复杂度。TypeScript 主进程/utility process 足够。
2. **MiniCode AgentLoop 的原始策略**：其默认 `maxSteps=32`，围绕文件修改、命令执行、失败恢复和子 agent 设计，不能原样迁移。Hobbes 应保留通用循环能力，但重新定义工具集、任务预算、完成条件和写入权限。
3. **所谓“流式回复”实现**：桌面协议能流式发出步骤事件，但两个 HTTP transport 都用 `BodyHandlers.ofString()` 阻塞读取完整响应，并非 token/SSE 流。协议形状可借鉴，实现不可直接复用。
4. **聊天作为会话真相**：MiniCode 的 JSONL session、resume/fork 对 coding task 合理；Hobbes 的长期真相是正文、意图和带证据的理解，聊天最多是短期审计材料。
5. **通用会话压缩**：`CompactService` 把旧消息总结为一段 continuation summary，并保留最近 8 条/约 8k tokens。小说中“谁知道什么、作者隐藏什么、证据出现在哪一章”不能压成一段无类型文本。
6. **Markdown Project Memory**：文件可读性很好，但缺少实体关系、证据锚点、有效版本区间、冲突和查询能力，不适合作品理解主库。
7. **明文 settings 密钥**：MiniCode 支持 home `settings.json` 保存 apiKey。Hobbes 应改用 OS 凭据存储；项目目录不得包含密钥。
8. **coding 专用 tools/MCP/sub-agent**：shell、任意文件写入、MCP 和子 agent 不属于 MVP 核心。Hobbes 的 Agent Core 首先只需要作品读取、搜索、记忆和候选产物工具。

### 5.3 可复用的不是代码，而是接口边界

MiniCode 仓库未发现 LICENSE 文件，因此在没有额外授权信息前，不应复制其实现代码。即使权属允许，Hobbes 与它的领域模型差异也足以支持“借鉴模式、重新实现窄接口”的选择。

## 6. 本地数据模型

### 6.1 SQLite 与文件格式的边界

推荐项目目录：

```text
My Novel.hobbes/
  project.sqlite3        # 唯一事务性事实库
  assets/                # 图片等二进制附件，内容哈希命名
  backups/               # SQLite online backup / VACUUM INTO 生成的轮转快照
  exports/               # 可删除、可重建，不参与事务
```

SQLite 保存：

- 项目、章节顺序、正文当前版本和历史版本；
- 作者批注、AI 批注、灵感卡片；
- 文本锚点与失效状态；
- 作者意图、正文事实、读者认知、AI 推断和证据关系；
- workflow run、模型调用 provenance、usage/cost；
- migration、备份、schema 和完整性元数据。

文件系统保存：大附件、用户导出、数据库备份。可全文检索文本、embedding 和 UI decoration 都是可重建派生数据。

不要同时把 Markdown 文件和 SQLite 正文都当作可编辑真相源，否则冲突、监听器、原子性和版本归属会迅速复杂化。需要“用户可读”时提供显式导出与完整 project bundle。

### 6.2 核心实体

| 实体 | 关键字段 | 说明 |
|---|---|---|
| `project` | id, title, persona, settings, schema_version | 项目级配置，不存密钥 |
| `document` | id, project_id, kind, title, order_key, checkpoint_revision_id, working_content_json, working_hash | `kind=chapter` 为 MVP 主体；working content 是当前可编辑头 |
| `document_revision` | id, document_id, parent_id, branch_id, content_json, plain_text, content_hash, reason, created_at | 不可变快照 |
| `edit_batch` | id, document_id, base_checkpoint_id, steps_json, selection, actor, created_at | 短期恢复和锚点映射，可压缩 |
| `branch` | id, project_id, name, base_revision_id, status | 显式替代稿，不做自动 merge |
| `annotation` | id, kind, author, body, status, anchor_id, provenance_id | author/AI 语义严格分开 |
| `text_anchor` | 上节复合锚点字段 | 任何文本相关对象统一引用 |
| `inspiration_card` | id, body, state, optional_anchor_id | 可未归位 |
| `understanding_claim` | id, class, subject, predicate, value, certainty, authority, valid_from/to | 结构化作品理解 |
| `claim_evidence` | claim_id, anchor_id, role | 支撑、反证或作者修正 |
| `workflow_run` | id, type, state, input_scope, started/ended, error | 有界交互状态机 |
| `model_invocation` | provider, model, request_hash, prompt_version, schema_version, token_usage, cost, retention_policy | AI provenance 与成本审计 |
| `generated_span` | anchor_id, invocation_id, acceptance, parent_revision_id | AI 生成或改写正文来源 |

`understanding_claim.class` 至少区分：

- `author_intent`：作者明确声明，最高权威，可覆盖模型推断；
- `manuscript_fact`：文本已建立事实；
- `reader_belief`：读者在 `as_of_document/order` 时合理知道或误解什么；
- `ai_inference`：可撤销、有置信度、必须带证据；
- `open_question`：尚未对齐的矛盾或选择。

### 6.3 Migration 与备份

- 使用单调递增 migration，SQLite `user_version` 只作版本指针，迁移记录另有 checksum。
- 每次升级前创建一致性备份；失败则回滚并保持旧数据库可打开。
- 启用 WAL；正文提交使用足够强的同步级别，具体 `FULL`/`NORMAL` 由 Spike 测延迟后决定。
- 不直接复制正在写入的 `.db` 作为备份，使用 SQLite backup API 或 `VACUUM INTO`。
- 保留例如 10 个滚动本地备份，并提供“验证备份”和“恢复为新项目”，避免原地覆盖。
- 明确提示：MVP 不支持两台机器通过网盘同时编辑同一个 live SQLite 项目。

## 7. 版本模型

Hobbes 需要四种时间尺度，不应强迫一种机制承担全部职责：

| 层级 | 用户目的 | 技术机制 | 保留策略 |
|---|---|---|---|
| 编辑内撤销 | 刚才一句写错了 | ProseMirror history | 当前会话，有限深度 |
| 崩溃恢复 | 应用突然退出 | durable `edit_batch` + 当前 head | 秒级写入，恢复后压缩 |
| 历史版本 | 找回昨天/章节完成时状态 | immutable snapshot | 周期、关闭、显式里程碑 |
| 替代方案 | 比较两个写法/结构 | branch 指向 base snapshot，copy-on-write | 用户显式创建/归档 |

组合规则：

1. 编辑 transaction 先更新 editor state，同时进入内存队列。
2. 约 750 ms debounce 或失焦时，在一个 SQLite transaction 中追加 edit batch，并更新 `working_content_json` 与 `working_hash`。
3. 达到时间、操作数、章节关闭或 AI 改写边界时创建不可变 snapshot。
4. snapshot 后可删除已被覆盖且不再被锚点/审计引用的旧 edit batch。
5. 段落/块使用稳定 `block_id`。版本链通过 block lineage 与 snapshot diff 计算，不为每次击键建立“段落 commit”。
6. 分支是面向作者的“替代稿”，不是 Git branch。MVP 支持创建、切换、比较、采用整章或选段；不做三方自动合并。
7. AI 生成必须先落为候选 revision/patch，接受后才更新正文 head；拒绝仍可保留最小 provenance，但不污染正文。

为什么不照搬 Git：富文本 JSON 的行 diff 语义差、普通作者不需要 staging/rebase/merge，且 Git 无法自然表达批注锚点与作者/AI 权威。为什么不先上 CRDT：MVP 明确不包含协作，CRDT 会把 ID、tombstone、migration 和 bundle 复杂度提前引入，却不验证核心 magic moment。

## 8. AI 架构

### 8.1 通用 Agent Core + 任务 Profile

Hobbes 需要一个可复用的 Agent Core。它与 coding agent 一样能够根据当前任务主动选择工具、补充上下文、观察结果并继续推理；不同之处在于，它没有默认的 shell 和任意写权限，最终目标也不是持续执行，而是用尽可能短的用户可见输出帮助作者返回正文。

Agent Core 负责：

- model/tool 循环与消息状态；
- 工具注册、调用和结果回填；
- 取消、超时、重试和错误归一化；
- step、token、费用和 wall-clock 预算；
- 结构化完成结果与语义事件流；
- AI 私有工作记忆的按需读取和维护；
- provenance、trace 和输入 revision 校验。

每个任务通过 `TaskProfile` 组装：

```text
TaskProfile
  system prompt / output contract
  allowed tools
  context bootstrap policy
  step / token / time / cost budget
  write capability policy
  completion and close conditions
  persistence policy
```

推荐定义以下任务 Profile：

```text
StuckWorkflow
  IDLE
    → BUILD_CONTEXT
    → OBSERVE_AND_ASK         # 1 次结构化生成
    → WAIT_AUTHOR
    → ALIGN_AND_PROPOSE_SAVE  # 最多 1 次结构化生成
    → SAVE | DISCARD
    → CLOSED
```

`Stuck?` 默认约束的是用户可见交流轮数和最终输出长度，不把一次回复限制为一次模型调用。Agent 可在单次回复前多步使用只读工具，例如读取选区、搜索全文、读取相关章节、作者标注和 AI 私有记忆。默认不允许直接修改正文；保存作者标注或采用候选文本必须由用户确认。所有任务可随时取消、状态可恢复，并受 Profile 预算约束。

MVP 工具集建议：

- `read_selection` / `read_surrounding_text`
- `read_chapter`
- `search_manuscript`
- `read_author_annotations`
- `read_ai_memory` / `update_ai_memory`
- `query_project_structure`
- `query_current_revision`
- `propose_annotation` / `propose_text_patch`（只产生候选，不直接写入）

其他 workflow：

- `ChapterUnderstandingWorkflow`：保存后延迟执行，提取事实、人物、线索、读者认知与不确定性。
- `ReviewWorkflow`：作者显式请求时按结构、角色、线索等单一 lens 运行。
- `ReturnBriefWorkflow`：从最近编辑、未决意图和结构化理解生成可忽略的回归提示。
- `ProseGenerationWorkflow`：默认关闭；启用后只生成候选 patch，并强制 provenance。

### 8.2 结构化输出

模型不直接写数据库。每个 workflow 只接收版本化 JSON schema，例如 `StuckResponseV1`：

```json
{
  "recognition": "正文已经完成了什么；无可靠内容时为 null",
  "evidence": [{ "anchorId": "...", "quote": "..." }],
  "consequentialChoice": "当前最关键的一个选择",
  "question": "一个聚焦问题",
  "uncertainties": ["模型仍不知道什么"],
  "proposedArtifact": null,
  "shouldClose": false
}
```

应用侧完成 schema 校验、anchor 校验、版本新鲜度检查后才渲染或保存。OpenAI 官方文档建议在需要结构化用户响应时使用 JSON Schema Structured Outputs；工具调用只用于连接应用功能。Hobbes 因而不需要为了保存批注而让模型调用工具，应用在用户确认后执行领域命令即可。

### 8.3 Provider 抽象

推荐接口是能力驱动，而不是假设所有 API 等价：

```text
ModelGateway.generate({
  workflowType,
  messages,
  outputSchema,
  maxOutputTokens,
  timeout,
  privacyMode,
  abortSignal
}) -> semantic event stream + validated result + usage

ProviderCapabilities
  structuredOutput
  streaming
  promptCaching
  statelessMode
  retentionClass
  maxContextTokens
  usageReporting
```

实现建议：

- 用 Vercel AI SDK Core 统一常见 streaming、structured object、usage 与 Provider 接入；外层必须是 Hobbes 自有接口，避免 UI 和领域层绑定 SDK event/type。
- OpenAI 路径默认 Responses API、`store: false`，但 UI 不应把它描述为“零留存”。官方说明 API 数据默认不训练（除非主动 opt-in），但 abuse monitoring 默认可保留最多 30 天；ZDR 需要资格和组织配置。
- 每个 Provider 有独立的 privacy manifest，记录训练、默认保留、地域、server-side state、文件上传和 prompt cache 行为；用户切换 Provider 时重新确认。
- 网络协议对 renderer 暴露的是 Hobbes 语义事件，而不是厂商 SSE：`workflow.started`、`response.delta`、`response.validated`、`artifact.proposed`、`usage.recorded`、`workflow.failed`。
- 模型名、prompt 版本、schema 版本和实际 usage 都写入 provenance；不得只保存“由 AI 生成”。

MiniCode 的 Provider adapter、retry 和 error normalization 值得参考，但其接口只有 `next(messages)`，没有 structured output、stream、取消、隐私能力和任务预算，不能直接满足此设计。

### 8.4 作品长期理解与上下文压缩

不要把整本书和全部聊天不断塞回上下文。上下文包应按任务组装：

```text
固定产品指令
+ 当前选区及前后窗口
+ 当前章节正文或摘要
+ 与人物/线索/意图相关的 claims 和证据
+ 作者最近确认的约束
+ 本次短交互状态
+ 明确的输出 schema / token budget
```

后台增量分析：

1. 保存时计算变更的 block IDs 和 content hash。
2. 将引用这些块的派生 claim 标记 stale；作者意图只提示冲突，不自动失效。
3. 空闲时按章节生成候选 claim，必须引用当前 revision 的 anchor。
4. 合并前检查输入 revision；过期结果丢弃或重排队。
5. 作者修正写成高权威 claim，并抑制同类错误推断。

压缩分为三类：

- **正文压缩**：章节/场景摘要，始终可从正文重建并保留 revision/hash。
- **理解压缩**：把多条低层 claim 聚合为高层 claim，但保留证据边。
- **交互压缩**：只把已确认结论写入 author intent；聊天本身不进入长期 prompt。

MVP 先用 SQLite 查询、章节层级和显式证据检索。中文 FTS/embedding 都可作为派生索引；不要在验证需求前引入向量数据库。若使用 FTS5，应专门测试中文 tokenizer（包括 trigram）的召回与库体积。

### 8.5 成本控制

- `Stuck?` 只发送选区、局部窗口和命中的结构化记忆，不默认发送全书。
- 后台分析按 content hash 去重；未变化章节不重算。
- 为 workflow 设置请求数、输入 token、输出 token、时间和估算金额上限。
- 高质量模型用于关键对齐；便宜模型用于候选摘要/实体提取，但必须通过同一 eval 集。
- 使用 prompt caching 时记录真实 cached tokens；缓存是优化，不是数据模型。
- 支持项目级“仅手动 AI”“暂停后台分析”“本月预算”和“离线模式”。

## 9. 隐私与可靠性

### 9.1 Local-first 的准确含义

- 不登录、不联网也能创建、编辑、搜索、查看历史、恢复和导出。
- AI 是可选增强；使用云 Provider 时，只有当前 workflow 所需的最小上下文离开设备。
- 调用前提供可检查的发送范围；项目可禁止发送作者批注、隐藏结局或指定章节。
- 不将正文、批注、模型输入输出放入 telemetry、crash dump 或普通日志。默认日志只含 ID、长度、耗时和错误类别。
- “作品不用于训练”必须由具体 Provider 合同和设置支持，不能由客户端单方面保证。产品文案应显示当前 Provider 的训练与保留政策。

### 9.2 密钥

- 使用 Electron `safeStorage` 加密 API key，密文放用户级 app data；项目目录只存 provider profile ID。
- macOS 依赖 Keychain 且正式版必须稳定签名；Windows 使用 DPAPI。
- Linux 必须检测 `safeStorage.getSelectedStorageBackend()`；若为 `basic_text`，不允许静默宣称安全保存，应要求会话级密钥或指导配置 secret store。
- preload/renderer 永远拿不到明文密钥；请求在 main/utility process 发出。

### 9.3 自动保存和崩溃恢复

- 每次编辑先进入内存队列；750 ms debounce、窗口失焦、切章、关闭前强制 durable flush。
- DB 写入在单事务中更新 edit batch、materialized current doc、head revision 和相关 anchor。
- 启动时先执行快速完整性检查并检测未完成 workflow/edit batch；提供恢复副本，不覆盖最近可用快照。
- kill -9、磁盘满、migration 中断、Provider 超时、输出 schema 错误都必须进入自动化故障注入测试。
- 所有后台 AI 结果携带 input revision；旧结果不能覆盖新正文。

## 10. MVP 架构图

```mermaid
flowchart LR
  subgraph Renderer[Electron Renderer]
    UI[React UI]
    Editor[Tiptap / ProseMirror\nchapter editor]
    Deco[Derived decorations]
    UI --> Editor
    Editor --> Deco
  end

  Bridge[Typed preload IPC\nvalidated commands/events]

  subgraph Main[Electron Main / Application Core]
    Commands[Domain command handlers]
    Repo[Repository layer]
    Versions[Version + anchor service]
    Workflow[Bounded workflow engine]
    Backup[Autosave / backup / migration]
    Secrets[OS credential adapter]
  end

  subgraph Worker[Utility process / worker]
    Context[Context assembler]
    Analysis[Incremental understanding]
    Gateway[ModelGateway\nAI SDK provider adapters]
  end

  DB[(project.sqlite3)]
  Files[(assets / backups / exports)]
  Cloud[(Optional cloud model)]

  Renderer <--> Bridge <--> Commands
  Commands --> Repo --> DB
  Commands --> Versions --> DB
  Commands --> Workflow --> Worker
  Worker -->|read-only context / derived result staging| DB
  Gateway --> Cloud
  Secrets --> Gateway
  Backup --> DB
  Backup --> Files
```

关键边界：renderer 无文件、SQL、密钥或任意网络权限；workflow 不拥有数据库写权限，只能返回候选结果；领域 command 在用户确认和版本校验后提交事实。

## 11. 1–2 周纵向 Spike

目标不是做“迷你写作软件”，而是用一条真实链路消除四个最高风险：中文编辑、批注锚点、崩溃恢复、短 AI 闭环。

### 11.1 范围

用 8–10 个工作日完成一条纵向路径：

1. Electron + React + Tiptap 桌面壳，支持项目和章节。
2. SQLite 保存正文、revision、edit batch、author annotation、AI annotation、intent 和 invocation。
3. 中文正文选择 → `Stuck?` → 结构化 observation/question → 作者回答 → 保存 intent → UI 收起。
4. 批注在插入、删除、拆段、合段、粘贴和 undo/redo 后继续指向正确文本；失败时显式 orphan。
5. 后台生成一份带证据的 reader-understanding 列表，并在正文变化后只更新受影响部分。
6. OpenAI 与 mock provider 两个 adapter；真实调用 `store:false`，支持取消、超时、usage 记录。
7. macOS 签名外的本地包与 Windows CI 包至少各产出一次；进行强杀恢复测试。

明确不做：完整样式系统、DOCX 高保真、云同步、实时协作、通用聊天、coding 专用工具、MCP、子 agent、向量数据库、自动合并分支。

### 11.2 建议日程

| 日 | 交付 |
|---:|---|
| 1 | 桌面壳、安全 IPC、SQLite migration、项目/章节最小结构 |
| 2 | Tiptap schema、中文输入与 10–30 万字分章语料基准 |
| 3 | 复合锚点、transaction mapping、20 类编辑变换测试 |
| 4 | autosave、edit batch、snapshot、kill -9/磁盘错误恢复 |
| 5 | mock `StuckWorkflow`、结构化输出和保存意图闭环 |
| 6 | Provider gateway、真实 streaming/cancel/timeout/usage |
| 7 | 增量 reader-understanding、证据与 stale-result 防护 |
| 8 | 历史查看、AI provenance、基础导入导出 |
| 9 | macOS/Windows 打包、native SQLite、key storage 验证 |
| 10 | 真实作者测试、指标复盘、ADR 接受/推翻 |

### 11.3 验收门槛

- 中文 IME 连续输入 30 分钟无丢字、重复提交、光标跳动；目标机器上编辑输入到绘制 p95 < 50 ms。
- 单章 3 万汉字、项目 30 万汉字时，开章 < 500 ms、保存不造成可感知卡顿；整书不进入单 editor DOM。
- 20 类锚点编辑用例中，常规插删/拆合/撤销恢复率 ≥ 95%；其余必须标成 ambiguous/orphaned，错误静默重挂为 0。
- 连续 50 次随机时刻强杀后数据库均可打开，已确认保存的数据不丢；自动保存窗口内最大可接受损失 ≤ 2 秒。
- AI 输出 schema 校验成功率 ≥ 99%；失败时正文与长期理解不发生写入。
- `Stuck?` 默认最多两轮用户可见交流；内部工具/模型步骤不超过 Task Profile 预算；保存后焦点返回正文，不自动续问。
- 网络抓取日志证明只发送声明范围；密钥不出现在 renderer、项目文件、日志和 crash report。
- reader-understanding 的每条结论都能打开证据；作者修正后旧推断不再作为当前事实出现。

### 11.4 Spike 决策点

- Tiptap vs Lexical：用同一语料、同一锚点测试矩阵、同一机器比较，不以 demo 手感决定。
- `better-sqlite3` 原生模块的三平台打包是否稳定；若失败，再评估 Node 内建 SQLite、独立 service 或 Tauri SQL plugin。
- 结构化输出是否适合边生成边展示；若 partial object 不稳定，宁可展示阶段状态并在完整校验后一次呈现短回答。
- FTS5 trigram 对中文人物名、短线索和引用的召回是否足够；不足时再加 embedding 索引。
- `synchronous=FULL` 是否影响输入体验；只有实测不达标才调整，并保留强制 checkpoint 策略。

## 12. 风险清单

| 风险 | 概率 | 影响 | 缓解/验证 |
|---|---|---|---|
| 中文 IME 与 decorations 互相干扰 | 中 | 高 | composition 期间不重绘非必要 decoration；双编辑器 Spike |
| 长章节导致 selection/decorations 卡顿 | 中 | 高 | 按章加载、增量 decoration、性能门槛 |
| 批注在重写后错误重挂 | 中 | 高 | 复合锚点、置信状态、绝不静默猜测 |
| editor schema 升级破坏旧稿 | 中 | 高 | versioned JSON、fixture migration、升级前备份 |
| SQLite/native addon 跨平台打包失败 | 中 | 中 | 第 1 周即做三平台 build；锁版本和 ABI rebuild |
| AI 理解“听起来对”但证据错误 | 高 | 高 | 强制 evidence、author correction、golden eval |
| 后台结果覆盖新版本 | 中 | 高 | revision/hash compare-and-swap |
| Provider 结构化能力差异 | 高 | 中 | capability matrix、schema validation、per-provider contract tests |
| “不训练”被误解为“不保留” | 高 | 高 | 分开显示 training/retention/ZDR；不作统一承诺 |
| 自动保存造成 UI 抖动或磁盘压力 | 中 | 中 | worker 写入、batch/debounce、基准与 telemetry（无正文） |
| Electron 供应链和 XSS 放大本地权限 | 中 | 高 | 本地内容、CSP、sandbox、窄 IPC、依赖审计和及时升级 |
| 分支/版本 UI 诱导用户做工程管理 | 中 | 中 | 用“替代稿/里程碑”语言，只提供有限操作 |
| DOCX round-trip 期望过高 | 高 | 中 | 明确 ImportReport，MVP 不承诺格式/评论无损 |

## 13. 建议 ADR

以下 ADR 均应先标为 Proposed，在 Spike 后逐项接受：

1. **ADR-001 Desktop shell：Electron over Tauri for MVP**  
   决策驱动：现有经验、Chromium 一致性、验证速度；复审触发：包体/内存/安全成为发布阻塞。
2. **ADR-002 Editor kernel：Tiptap over Lexical**  
   决策驱动：ProseMirror mapping/decoration 和实现速度；复审触发：中文/性能/锚点门槛失败。
3. **ADR-003 Canonical document format：versioned ProseMirror JSON in SQLite**  
   HTML/Markdown/DOCX 仅为 adapters。
4. **ADR-004 Persistence：SQLite transactional core with file-backed assets/backups**  
   禁止双真相源；规定 migration、WAL、backup 和 restore。
5. **ADR-005 Anchoring：mapped position + block ID + text quote fallback**  
   规定 ambiguous/orphaned 语义和测试矩阵。
6. **ADR-006 Versioning：undo + edit batches + snapshots + explicit alternatives**  
   明确拒绝 Git/CRDT 作为 MVP 用户模型。
7. **ADR-007 AI runtime：shared Agent Core with bounded Task Profiles**
   Agent Core 提供适应性循环；每个任务限制 prompt、工具、权限、预算、schema、完成条件和持久化策略。用户可见交互有界，不等于内部只能单次模型调用。
8. **ADR-008 Model integration：Hobbes ModelGateway wrapping AI SDK providers**  
   Provider 能力与隐私策略显式化，不把第三方 event/type 泄漏到领域层。
9. **ADR-009 Memory：authority-aware claims with evidence**  
   摘要与 embedding 都是可重建缓存，作者意图为高权威事实。
10. **ADR-010 Secrets and privacy：OS key storage and per-provider disclosure**  
    renderer 不接触密钥；训练与保留承诺分开。

## 14. 仍需实验确认

以下事项不能仅凭文档或社区声量决定：

- Tiptap 与 Lexical 在中文拼音、五笔、候选词、全角标点和撤销组合上的真实稳定性。
- 3 万汉字单章、数百 decorations、数十实时锚点下的输入延迟和内存。
- 复合锚点面对大段搬移、跨段剪切、全章替换和导入后的恢复率。
- 结构化输出在目标 Provider/模型上的 schema 成功率、证据真实性和中文简洁度。
- 章节摘要 + claims 检索能否胜过“发送全文”，以及何时需要 embeddings。
- DOCX 用户需求的真实优先级和可接受损失。
- Electron + better-sqlite3 在 macOS arm64/x64、Windows x64 和 Linux 的签名、升级、迁移与恢复。
- 作者是否信任“发送范围预览”，以及它是否造成新的认知负担。

## 15. 证据与来源

### 仓库内产品依据

- [Product Brief](./product-brief.md)
- [Interaction Model](./interaction-model.md)
- [MVP Scope](./mvp.md)
- [Validated Use Cases](./validated-use-cases.md)
- [Decision Log](./decision-log.md)
- [Open Questions](./open-questions.md)

### MiniCode 代码依据（只读）

- `/Users/bytedance/minicode4j-main/frontend/desktop/electron/main.cjs`
- `/Users/bytedance/minicode4j-main/frontend/desktop/electron/preload.cjs`
- `/Users/bytedance/minicode4j-main/frontend/desktop/src/protocol.ts`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/core/loop/AgentLoop.java`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/model/openai/HttpOpenAiTransport.java`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/model/anthropic/HttpAnthropicTransport.java`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/session/store/SessionStore.java`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/context/compact/CompactService.java`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/memory/ProjectMemoryStore.java`
- `/Users/bytedance/minicode4j-main/src/main/java/minicode/config/RuntimeConfigLoader.java`

### 官方文档与上游仓库

- Tiptap：[core repository](https://github.com/ueberdosis/tiptap)、[persistence](https://tiptap.dev/docs/editor/core-concepts/persistence)、[Comments](https://tiptap.dev/docs/comments/getting-started/overview)、[AI Toolkit](https://tiptap.dev/docs/editor/extensions/functionality/ai-toolkit)
- ProseMirror：[guide（transactions/mapping）](https://prosemirror.net/docs/guide/)、[reference（decorations）](https://prosemirror.net/docs/ref/#view.Decoration)、[新代码仓库](https://code.haverbeke.berlin/prosemirror/prosemirror)
- Lexical：[repository/README](https://github.com/facebook/lexical)、[Editor State](https://lexical.dev/docs/concepts/editor-state)、[Key Management](https://lexical.dev/docs/concepts/key-management)
- Milkdown：[repository](https://github.com/Milkdown/milkdown)、[official guide](https://milkdown.dev/docs/guide/using-plugins)
- Slate：[repository/README](https://github.com/ianstormtaylor/slate)、[documentation](https://docs.slatejs.org/)
- Novel：[repository/README](https://github.com/steven-tey/novel)、[npm metadata](https://www.npmjs.com/package/novel)
- Electron：[process model](https://www.electronjs.org/docs/latest/tutorial/process-model)、[security checklist](https://www.electronjs.org/docs/latest/tutorial/security)、[safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)、[repository](https://github.com/electron/electron)
- Tauri：[architecture](https://v2.tauri.app/concept/architecture/)、[SQL plugin](https://v2.tauri.app/plugin/sql/)、[repository](https://github.com/tauri-apps/tauri)
- SQLite：[WAL](https://www.sqlite.org/wal.html)、[Online Backup API](https://www.sqlite.org/backup.html)、[FTS5](https://www.sqlite.org/fts5.html)
- better-sqlite3：[repository](https://github.com/WiseLibs/better-sqlite3)、[npm package](https://www.npmjs.com/package/better-sqlite3)
- Vercel AI SDK：[documentation](https://ai-sdk.dev/docs/introduction)、[repository](https://github.com/vercel/ai)（npm `ai` 为 Apache-2.0）
- OpenAI 官方文档：[Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs)、[Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)、[Data controls](https://platform.openai.com/docs/guides/your-data)

版本、活跃度和商业条款是时间敏感事实；进入实现前应重新检查锁定版本和合同条款。
