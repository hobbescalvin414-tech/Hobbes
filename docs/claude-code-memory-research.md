# Claude Code 记忆机制调研与 Hobbes V0 建议

- 状态：Proposed
- 日期：2026-08-29
- 调研对象：`@anthropic-ai/claude-code` 2.1.88 的 source map 还原源码
- 目标：识别可复用机制，并给出以正文为中心的最小项目记忆设计

## 1. 结论

Claude Code 并不存在一个统一的“记忆数据库”。源码中至少有三套用途不同、生命周期不同的机制：

1. `CLAUDE.md`、`CLAUDE.local.md` 和 `.claude/rules/*.md` 是用户维护的长期指令。
2. auto-memory 是 Claude 可读写的跨会话、项目级工作记忆，由 `MEMORY.md` 索引和按主题拆分的 Markdown 文件组成。
3. session memory 是单次会话的滚动摘要文件，主要服务于上下文压缩，不是跨会话项目事实。

Claude Code 的核心经验不是“把记忆写进 Markdown”，而是：

- 将固定指令、跨会话经验和会话压缩分开；
- 给记忆写入者极窄的工具权限；
- 用索引、按需召回、单文件上限和会话总预算控制上下文增长；
- 把记忆明确视为可能过期的历史观察，要求在行动前核对当前状态；
- 提供查看、编辑、关闭和整理入口。

Hobbes 应复用这些原则，但不应复用其自由文本文件模型和“Agent 直接改长期记忆”的默认权限。小说项目记忆不是固定工程规范，而是对作品和作者意图的当前工作假设；它需要显式来源、权威层级、不确定性、最近确认时间和替代关系。

建议 V0 只增加一个项目级、AI-owned、可重建的 `project_memory_item` 集合，以及一个只读工具和一个候选更新出口。记忆写入由应用层提交策略完成，不让模型直接写 SQLite，也不让记忆自动变成作者批注或正文。

这会改变 ADR-0002 当前把“AI private long-term memory and rebuild tooling”整体延后的范围。建议在实现前单独确认这一范围变更；本报告不直接修改该 ADR 的状态。

## 2. 材料与可信度

附件安全检查结果：

- ZIP SHA-256：`e212a7fe19fc323e2cd71327230f8fc54246d205ce2144b9de1e6d9ae8fa44d6`
- 压缩大小：77,071,896 bytes
- 条目数：5,724
- 解压后总大小：180,402,522 bytes
- 最大条目：`package/cli.js.map`，59,766,257 bytes
- 未发现绝对路径、`..` 路径穿越、符号链接、特殊文件或异常压缩比
- 归档仅解压到 `mktemp` 创建的临时目录；未执行其中脚本、二进制、安装或构建命令

附件 README 声明源码由公开 npm 包及 source map 的 `sourcesContent` 还原，并非 Anthropic 原始仓库结构；`package/package.json` 标记版本为 2.1.88。因此：

- 本文引用的函数、常量、提示词和控制流属于较强的源码证据；
- feature flag 的默认值、远端配置和内部用户条件意味着某条路径“存在”不等于所有用户都“启用”；
- 产品文案、服务端同步行为和发布版本差异不能仅凭该附件完全确定；
- 源码注释提到但附件未包含的测试结果，只作为实现者说明，不当作独立验证。

下文路径均相对于附件中的 `restored-src/src/`。

## 3. Claude Code 的实际实现

### 3.1 固定项目指令：CLAUDE.md 层级

`utils/claudemd.ts:1-25` 定义了加载层级：

1. Managed：组织策略文件；
2. User：`~/.claude/CLAUDE.md`；
3. Project：从根目录到当前目录逐层发现 `CLAUDE.md`、`.claude/CLAUDE.md`、`.claude/rules/*.md`；
4. Local：逐层发现 `CLAUDE.local.md`。

后加载、离当前目录更近的文件被描述为更高优先级。规则文件还可通过 frontmatter `paths` 只对匹配路径生效；`@include` 最深递归 5 层，并以已处理路径集合防止循环（`utils/claudemd.ts:537-685`）。

`getMemoryFiles` 按上述顺序读取指令文件，并额外读取 auto-memory 和 team-memory 的入口文件（`utils/claudemd.ts:790-1007`）。`getClaudeMds` 将内容包装为“必须遵守、覆盖默认行为”的上下文（`utils/claudemd.ts:1153-1195`），`getUserContext` 再把它放入会话上下文并缓存（`context.ts:152-187`）。压缩后缓存会被清理，指令重新加载。

这里的“memory”主要是历史命名；它在语义上是稳定指令，不是 AI 对项目的可变理解。

### 3.2 跨会话 auto-memory

#### 存储与作用域

auto-memory 默认开启，可通过环境变量、`--bare`、远程存储能力和项目设置关闭（`memdir/paths.ts:21-55`）。默认目录为：

```text
~/.claude/projects/<sanitized-canonical-git-root>/memory/
```

路径由 canonical git root 派生，因此同一仓库的不同 worktree 共享记忆（`memdir/paths.ts:198-235`）。也可由受信任的 user/local/policy settings 或运行环境重定向；项目内受版本控制的设置不能把记忆目录指向任意敏感路径（`memdir/paths.ts:95-185`）。

可选 team memory 位于 auto-memory 的 `team/` 子目录，并具有同步逻辑。Agent 自身还可声明 user、project 或 local 三种独立 memory scope（`tools/AgentTool/agentMemory.ts:12-64`）。这些扩展作用域均不适合 Hobbes V0。

#### 内容模型

普通模式使用：

```text
memory/
  MEMORY.md       # 简短索引
  user_role.md    # 主题文件
  feedback_*.md
  project_*.md
  reference_*.md
```

主题文件带 `name`、`description`、`type` frontmatter。允许的类型是 `user | feedback | project | reference`（`memdir/memoryTypes.ts:14-30`）。提示词要求：

- 按语义主题组织，不按日期堆积；
- 更新或移除错误、过期内容；
- 写前检查已有文件，避免重复；
- `MEMORY.md` 只保留短链接和检索提示，不直接承载正文；
- 不保存能从代码、Git 或 `CLAUDE.md` 推导的信息，也不保存当前任务临时状态（`memdir/memoryTypes.ts:183-195`；`memdir/memdir.ts:199-257`）。

`MEMORY.md` 最多注入 200 行和约 25 KB，超出后截断并附警告（`memdir/memdir.ts:34-103`）。

#### 谁决定写、何时写

有两条互斥路径：

1. 主 Agent 的系统提示词一直包含记忆保存规则，模型可以在普通任务中自行调用 Write/Edit 写入 auto-memory。默认 auto-memory 路径有免确认写入权限（`memdir/paths.ts:57-77`；`utils/permissions/filesystem.ts:1565-1580`）。
2. 若主 Agent 没有写记忆，可选的 `extractMemories` 后台 fork 在一次完整 query loop 结束后补提取。它只分析自上次游标后的模型可见消息；若检测到主 Agent 已写，则跳过该区间（`services/extractMemories/extractMemories.ts:1-13,82-148,329-360`）。

后台 extractor 默认每个合格 turn 都可运行，但实际频率受远端配置控制。它最多运行 5 turns，使用父会话 prompt cache，不写入主 transcript（`services/extractMemories/extractMemories.ts:374-427`）。重叠触发会合并，只保留最新上下文并在当前提取完成后补跑一次（`services/extractMemories/extractMemories.ts:503-521,554-566`）。

其权限边界很窄：Read/Grep/Glob、只读 Bash，以及仅限 auto-memory 目录的 Edit/Write；其他工具全部拒绝（`services/extractMemories/extractMemories.ts:166-221`）。提取 prompt 明确禁止重新调查代码，只能依据最近消息更新记忆，并先读取可能更新的文件再并行写入（`services/extractMemories/prompts.ts:29-43`）。

#### 如何读入 prompt

存在两种受 feature flag 控制的召回方式：

- 索引模式：`MEMORY.md` 与各层 `CLAUDE.md` 一起进入 user context；系统 prompt 同时注入如何保存、何时读取、如何核验的规则（`utils/claudemd.ts:979-990,1153-1195`；`memdir/memdir.ts:419-489`）。
- 按需召回模式：不注入 `MEMORY.md`，而是在每个用户 turn 开始时异步扫描主题文件，依据文件名、description、type 和 mtime 让一个小型 side query 最多选择 5 个文件（`memdir/findRelevantMemories.ts:18-130`；`utils/attachments.ts:2334-2424`）。若预取没有在当前 Agent loop 的工具阶段前完成，该轮不会等待它。

目录扫描递归读取 `.md` 的前 30 行，排除 `MEMORY.md`，最多保留按 mtime 排序的 200 个文件（`memdir/memoryScan.ts:21-75`）。选中的每个文件最多注入 200 行或 4 KB，一次最多约 20 KB；单会话累计达到 60 KB 后停止继续预取（`utils/attachments.ts:269-289,2268-2321,2383-2385`）。同一会话已注入或被工具读取的文件不会重复注入；压缩移除旧 attachment 后可重新召回（`utils/attachments.ts:2244-2265,2506-2540`）。

记忆超过一天时会附带“这是时间点观察、行动前核对当前状态”的提醒（`memdir/memoryAge.ts:22-52`）。全局提示也要求冲突时相信当前观察并更新或删除旧记忆（`memdir/memoryTypes.ts:197-255`）。

#### 整理与防膨胀

除写时去重和索引硬上限外，可选 auto-dream 会做周期整理：默认门槛是距上次至少 24 小时且出现至少 5 个其他会话，另有 10 分钟扫描节流和文件锁防重入（`services/autoDream/autoDream.ts:54-99,130-190`）。它读取近期日志、已有主题和必要的 transcript 片段，合并重复内容、删除已证伪事实并修剪索引（`services/autoDream/consolidationPrompt.ts:15-64`）。该功能默认是否开启依赖用户设置或远端 feature flag，不应视为稳定的普遍行为。

### 3.3 单会话 session memory 与压缩

session memory 存放在：

```text
<project-session-dir>/<session-id>/session-memory/summary.md
```

见 `utils/permissions/filesystem.ts:257-270`。它是固定章节的 Markdown 模板，记录当前状态、任务规格、文件、流程、错误、学习、结果和 worklog（`services/SessionMemory/prompts.ts:11-41`）。

默认在会话上下文达到约 10,000 tokens 后初始化；之后至少再增长 5,000 tokens，并在自然停顿或累计 3 个工具调用时更新（`services/SessionMemory/sessionMemoryUtils.ts:31-36,169-195`；`services/SessionMemory/sessionMemory.ts:134-180`）。更新由 forked Agent 完成，唯一允许的写工具是对该精确文件的 Edit（`services/SessionMemory/sessionMemory.ts:272-325,457-482`）。

单节建议上限约 2,000 tokens，总文件上限约 12,000 tokens；超限时提示模型压缩，真正进入 compact summary 前还会按节截断（`services/SessionMemory/prompts.ts:8-9,164-195,249-324`）。

当 session-memory compact 的两个实验开关均开启时，自动或手动 compact 优先使用该文件替代重新总结整个旧对话；系统保存最近消息并避免切断 tool_use/tool_result 对。文件不存在、仍是空模板、游标丢失或压缩后仍超预算时，回退到传统 compact（`services/compact/sessionMemoryCompact.ts:399-630`；`services/compact/autoCompact.ts:287-320`；`commands/compact/compact.ts:54-83`）。

传统 compact 则通过一次只输出文本的模型调用生成详细 continuation summary（`services/compact/prompt.ts:12-143`）。两种机制都只解决“当前会话如何继续”，不应被当作作品长期理解。

### 3.4 用户检查、编辑和控制

- `/memory` 列出 User、Project、Local 指令文件，并可打开 auto-memory、team-memory 和 Agent memory 文件夹；选择文件后用外部编辑器编辑（`commands/memory/memory.tsx:14-88`；`components/memory/MemoryFileSelector.tsx:50-152`）。
- 同一界面可切换 auto-memory 和 auto-dream（`components/memory/MemoryFileSelector.tsx:200-238,323-356`）。
- 自动写入后显示“Memory updated … · /memory to edit”（`components/memory/MemoryUpdateNotification.tsx:21-43`）。
- 主提示词要求在用户说“forget”时删除相关条目（`memdir/memdir.ts:241-244`）。
- 内部用户还可调用 `/remember`：比较各层记忆，提出 promotion、去重、过期和冲突修正，但明确要求先展示建议、获得批准后再改（`skills/bundled/remember.ts:9-81`）。

源码中没有发现一个面向所有用户的、事务化的“清空并重建 auto-memory”产品流程。用户主要通过文件夹/编辑器直接管理，或依赖模型执行删除和整理。

## 4. 证据与推断边界

| 结论 | 证据等级 | 说明 |
|---|---|---|
| auto-memory 默认是按 canonical git root 隔离的跨会话文件目录 | 明确源码 | `memdir/paths.ts:198-235` |
| 主 Agent 与 turn-end extractor 都可能写记忆 | 明确源码 | `memdir/paths.ts:57-63`；`services/extractMemories/extractMemories.ts:345-360` |
| 按需召回最多选择 5 个文件，并有单文件/单会话预算 | 明确源码 | `memdir/findRelevantMemories.ts:18-24`；`utils/attachments.ts:269-289` |
| mtime 是记忆新鲜度的主要信号 | 明确源码 | `memdir/memoryAge.ts:1-52` |
| auto-dream 面向所有 2.1.88 用户默认运行 | 不能确认 | 存在用户设置和远端 feature flag |
| auto-memory 的内容具有可靠事实性 | 不成立 | 提示词明确要求核验；存储本身没有证据和权威模型 |
| `/memory` 提供语义化冲突解决和重建 | 不成立 | 它主要打开文件或目录并切换功能 |
| session memory 是长期项目记忆 | 不成立 | 路径和生命周期均按 session 隔离，主要服务 compact |

## 5. 对 Hobbes 的适用性

### 5.1 值得复用

1. **记忆与指令、会话摘要分层。** Hobbes 的产品规则、项目工作假设和一次 Stuck? 的短期状态不能混在一个字段或 transcript 中。
2. **索引/摘要只负责导航。** 小型、高权威摘要可进入 prompt，细节按需读取；摘要必须可从结构化记录重建。
3. **窄工具权限。** 记忆任务只能读必要的正文、作者标注和当前记忆；写动作只能产生候选，由应用层提交。
4. **显式预算。** 限制活跃条目、单条长度、注入数量和总 tokens，而不是等上下文爆满再处理。
5. **更新而非追加日志。** 围绕语义主题维护当前理解，旧理解保留为 superseded 历史，而不是把每次对话都累积进 prompt。
6. **新鲜度提示与当前状态核验。** 记忆是历史观察，不是永真事实；当前正文和作者当前表达优先。
7. **用户可检查和停用。** 记忆应有明确入口，可纠正、忘记、清空和重建。
8. **后台工作 best-effort。** 将来即使增加后台维护，也不能阻塞正文保存和关闭。

### 5.2 不应照搬

1. **不要把项目记忆写成 CLAUDE.md 式固定指令。** 工程规范通常希望稳定服从；小说意图可能刻意摇摆、试探和反转。把旧想法放进“必须遵守”的 prompt 会压制探索。
2. **不要让主 Agent 静默直接写长期记忆。** Claude Code 的默认 auto-memory 路径允许免确认写入；Hobbes 应由任务输出候选、应用提交并提供撤销或确认。
3. **不要用 mtime 代表真实性。** 最近写入不等于最近被作者确认；必须单独记录来源、确认时间、适用 revision 和替代关系。
4. **不要把 Markdown 文件当唯一事实库。** 它缺少事务、稳定 ID、来源关系、冲突状态和安全的局部更新。Hobbes 已选择 SQLite 作为项目事实库。
5. **不要从所有对话自动抽取。** 写作讨论常含试探、反例和被放弃的可能性。turn-end extractor 很容易把“讨论过”误写成“决定了”。
6. **不要在 V0 复制 auto-dream、transcript 搜索或模型相关性选择器。** 它们增加成本和不可解释性，尚未验证能改善 Hobbes 的核心 magic moment。
7. **不要引入 user/team/agent 多重 scope。** V0 只需要单项目作用域；跨项目作者画像已经明确延后。
8. **不要把 session compact summary 当作品理解。** 对话续接摘要可以省 token，但不能可靠表达叙事秘密、视角差异或被后续构思替代的意图。

## 6. Hobbes V0 最小项目记忆

### 6.1 领域语义

项目记忆定义为：

> Hobbes 对当前作品和作者意图的、可检查且可撤销的工作理解。它帮助任务选择上下文，不约束作者，也不直接定义正文事实。

V0 只保存短小的“记忆条目”，不建通用 claim 图谱。建议种类：

- `intent`：作者希望作品产生的效果或未来安排；
- `constraint`：明确不要做什么、必须保留什么；
- `character`：当前人物动机、关系或秘密的工作理解；
- `plot`：当前事件因果、伏笔或揭示顺序的工作理解；
- `style`：仅限本项目的表达偏好；
- `open-question`：尚未对齐、会影响当前写作的问题。

条目是简短自然语言，不要求拆成 subject/predicate/object。人物知识图谱、关系边、时间区间和复杂 Claim 类型延后。

### 6.2 权威顺序

运行时严格使用以下顺序：

```text
本次交互中作者当前明确表达
  > 当前正文与作者标注
  > 较早且仍 active 的项目记忆
  > AI 推测
```

规则：

- 高层来源与低层记忆冲突时，不用低层记忆补齐或改写高层来源。
- 当前正文与作者标注互相冲突时，视为待澄清，不由 AI 自动判定作者“真正想要什么”。
- AI 推测不能 supersede 作者来源；只能标为 tentative，或生成 `open-question`。
- “最近”依据 `last_confirmed_at` 和来源 revision，而不是数据库 `updated_at`。

### 6.3 存储形式

继续使用项目 SQLite，增加独立于 `annotations` 的窄表：

```text
project_memory_item
  id
  project_id
  topic_key                 # 去重/替换用的稳定短键，不要求全局 ontology
  kind                      # intent | constraint | character | plot | style | open-question
  statement                 # 当前工作理解，建议 <= 400 字符
  certainty                 # confirmed | likely | tentative
  source_kind               # alignment | stuck-answer | author-annotation | manuscript | ai-inference
  source_refs_json          # document/annotation/session 引用及必要 quote
  source_revisions_json     # V0 可用整章 revision
  status                    # active | needs-review | superseded
  superseded_by             # nullable，自关联
  last_confirmed_at         # nullable；只在作者明确确认时更新
  created_at
  updated_at
  producer_profile_version  # nullable
  producer_invocation_id    # nullable
```

另在项目级保存单调递增的 `memory_generation`。清空、开始重建或批量替换时递增；任何较早 invocation 的候选都因 generation 不匹配而拒绝提交。

V0 不需要：单独图数据库、embedding 表、通用三元组、block 级有效区间或复杂 merge engine。

### 6.4 读取与写入边界

Agent 可用能力：

- `read_project_memory(query?, kinds?, limit?)`：只返回 active/current 条目及来源摘要；默认不返回 superseded 历史。
- `propose_project_memory_update(...)`：只写 invocation-local candidate，不接触 SQLite。

应用服务负责：

- schema、枚举、长度和来源引用校验；
- 检查 document revision、annotation revision 和 `memory_generation`；
- 执行 insert/supersede/mark-needs-review；
- 记录 profile/model/prompt/schema provenance；
- 发布 UI 通知并提供撤销。

不要把 `update_ai_memory` 作为 Agent Core 的普通数据库写工具。现有 `StuckService` 的“Agent 返回候选，应用确认后保存”边界应保持。

### 6.5 何时产生和更新

V0 只允许三个显式入口：

1. **项目创建对齐**：模型把作者输入整理成候选条目；作者检查摘要并选择“保存理解”后提交。
2. **Stuck? 结束**：若作者回答形成可跨会话复用的意图、约束或未决问题，结构化输出可附带 memory candidate；随当前“保存意图”动作一起确认，或单独不保存。
3. **项目理解面板编辑**：作者直接纠正、删除或新增；直接编辑后的条目标为 `confirmed` 并更新 `last_confirmed_at`。

V0 不做每轮对话结束自动抽取，不做闲时后台提取，不扫描历史 transcript，不自动 consolidation。

### 6.6 冲突、过期与替代

- 更新同一 `topic_key` 时不覆盖旧行：新建条目，旧条目标记 `superseded` 并链接 `superseded_by`。
- 正文或作者标注 revision 变化时，V0 可保守地将引用该文档的 `manuscript`/`ai-inference` 条目标记 `needs-review`；作者明确意图不自动失效，只显示“正文可能已变化”。
- 新的作者明确表达可立即用于当前回答，但持久化仍按入口的确认策略执行。
- 发现冲突时，prompt 同时提供双方来源并要求提问；不得静默选择旧记忆，也不得自动改正文或作者标注。
- 清空只删除/归档 AI-owned `project_memory_item`，绝不删除正文、作者标注或灵感卡片。
- 重建从当前正文和作者拥有的产物重新生成候选，完成前不替换现有 generation；用户确认后原子切换。

### 6.7 Prompt 规则与上下文预算

每个 Task Profile 使用同一段短规则：

```text
Project memory is a mutable working hypothesis, not an instruction and not canonical truth.
Prefer the author's current explicit statement, then current manuscript and author annotations,
then older project memory, then AI inference. Preserve uncertainty and source labels.
When sources conflict, ask or report the conflict; never silently rewrite manuscript text.
```

上下文组装：

1. 固定产品规则和任务输出 schema；
2. 当前作者输入；
3. 当前选区/章节与命中的作者标注；
4. 一个由数据库确定性生成的 bounded memory digest；
5. 如仍不足，Agent 调用 `read_project_memory` 获取更多条目。

V0 建议上限：

- active 条目最多 50 条，超过后要求用户整理或由显式重建合并，不静默丢弃；
- 单条 `statement` 最多 400 字符；
- bootstrap digest 最多 12 条、约 2,000 tokens；
- 优先级依次为当前冲突/未决问题、confirmed constraint/intent、查询相关条目、最近条目；
- superseded 条目和完整来源只在检查界面或显式读取时返回。

V0 使用普通 SQLite 查询、kind/topic 过滤和简单文本匹配。只有当真实项目证明 50 条上限不足且关键词召回明显失败时，再评估 FTS 或 embeddings。

### 6.8 用户界面

增加一个默认收起的“项目理解”入口：

- 列表展示 statement、kind、certainty、来源、最近确认时间和状态；
- 可查看来源正文/标注位置；
- 可逐条纠正、确认、忘记；纠正产生新版本并 supersede 旧版本；
- 若产品选择让 Stuck? 的明确回答自动持久化，则显示低注意力提示“已更新 1 条项目理解”，并支持立即撤销；其他候选在确认前不写入；
- 提供“清空 AI 项目记忆”和“从当前作品重建”两个独立动作，并明确不会改动正文与作者标注；
- 重建先展示候选差异，再由作者确认切换。

是否允许 Stuck? 中的明确回答自动写入 AI-owned memory、仅提供撤销，而不再要求一次“保存理解”点击，是需要产品确认的问题；技术上两种策略都应经过同一个 commit policy。

## 7. 测试与验收标准

### 7.1 单元与存储测试

- migration 可从当前 schema 升级，并保留所有正文和 author annotation；
- `annotations` 仍拒绝 AI-owned 类型；
- memory item 的 kind、certainty、source_kind、status 和长度约束由领域层及 SQLite 共同校验；
- supersede 创建新行并保留旧行，不发生原地丢失历史；
- revision 或 `memory_generation` 不匹配时拒绝提交迟到候选；
- clear/rebuild 不删除或修改正文、作者标注和灵感卡片；
- prompt digest 在条目很多、中文长文本和来源很多时仍严格不超预算。

### 7.2 Agent/应用集成测试

- Agent 只有 read 和 propose 能力，不能直接写数据库或正文；
- 项目创建对齐在确认前不持久化；取消后无 memory item；
- Stuck? 可读取相关记忆，但旧记忆与当前作者回答冲突时以当前回答为准；
- Stuck? 产生的记忆候选在正文 revision 变化后不能提交；
- AI inference 不能 supersede confirmed author intent；
- 同一 topic 的重复候选被合并或拒绝，不无限追加；
- 关闭/清空记忆后，后续 prompt 不再包含旧条目。

### 7.3 产品验收场景

1. 作者在初始对齐中说“结尾才揭示朋友死亡”，保存后跨会话可被 Stuck? 正确召回。
2. 作者后来明确改为“第一章就让读者知道”，当前表达立即优先；旧条目可见但显示已被替代。
3. 正文出现与旧记忆相反的新段落时，Hobbes 不擅自判定哪一个正确，而是标记待确认并提出一个短问题。
4. 作者清空项目记忆后，正文和作者标注完全不变；重建只基于当前项目事实生成候选。
5. 在 50 条 active 记忆下，Stuck? 的上下文仍符合 token 预算，且不需要 embeddings。

## 8. V0 与后续边界

### 进入 V0

- 单项目作用域；
- `project_memory_item` 与 `memory_generation`；
- 来源、certainty、最近确认、status 和 supersedes；
- 项目创建对齐与 Stuck? 的候选更新；
- `read_project_memory` 和 invocation-local `propose_project_memory_update`；
- 应用层 freshness/authority/commit policy；
- bounded digest；
- 项目理解的检查、纠正、逐条忘记、清空和显式重建；
- 对应 migration、单元测试和端到端验收场景。

### 延后

- 自动 turn-end extraction；
- auto-dream 式定期 consolidation；
- 后台 Job/Scheduler 和 cruising；
- transcript 搜索与长期保存聊天；
- team、跨项目或 Agent 专属 memory；
- embeddings、向量数据库和语义 reranker；
- block 级增量失效；
- 完整 Claim/知识图谱、人物关系图和 reader-mind 投影；
- 自动把记忆提升为作者标注或改写正文。

## 9. 仍需产品对齐的问题

1. Stuck? 中作者的明确回答，是随“保存意图”一起持久化，还是允许自动更新 AI-owned memory 并提供撤销？
2. 作者直接编辑项目记忆后，它仍是 AI-owned working hypothesis，还是同时创建一条 author annotation？建议默认仍分开，只有显式“保存为作者标注”才进入作者事实域。
3. 当正文与作者标注冲突时，UI 应默认把哪一方显示在前？当前权威规则把二者放在同一层，需要更细的产品定义。
4. `style` 是单项目写作意图，还是未来跨项目作者偏好？V0 建议只允许前者。
5. 被 supersede 的条目保留多久？建议 V0 全部保留但默认隐藏，待真实体量出现后再定清理策略。
6. 重建是否必须逐条确认，还是允许一次确认整个 diff？
7. 哪些作者标注允许发送给云模型？“隐藏结局”等敏感标注是否默认排除，需要项目级隐私策略。
8. “50 条 active / 2,000 tokens”是否能覆盖真实长篇项目，需要用创作样本验证后调整。

## 10. 建议决策

采用 Claude Code 的分层、窄权限、按需召回、预算和可检查思想；不采用其 Markdown 主存储、无结构 mtime 新鲜度和模型直接持久化方式。

如果产品确认 V0 现在包含可演化项目记忆，下一步应新增一份 Hobbes ADR，明确修改 ADR-0002 的 V0 延后项，并以本报告第 6 至第 8 节作为最小范围。实现应先完成 schema、MemoryService、读取/候选工具和检查界面，再接入项目对齐与 Stuck?，不同时启动后台巡航或知识图谱。
