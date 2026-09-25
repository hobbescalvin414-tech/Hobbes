# 架构健康审计与必要修复 — 2026-09-25

## 结论与范围

Hobbes 的核心分层合理：正文持久化、产品会话、任务中立 Runtime、Provider adapters、Memory workspace 和 Electron 权限边界均有清晰职责。没有证据支持引入框架、插件、产品级多 Agent 或重新拆分整个系统。实际缺陷集中于异步交接、辅助功能失败传播、协议终止和旧数据兼容。

本轮确认并修复 **15 项 P1–P2 缺陷（8 项 P1、7 项 P2）**，未发现 P0；另有一项 P2 按作者明确决定暂缓。全部修复不增加产品功能、不修改正文授权规则、不扩大 Renderer 权限、不新增 SQLite migration。两路独立最终复审完成；其中 Renderer 终审补获的项目创建竞态已修复并再次复审，无剩余阻断项。

使用 `agent-friendly-review` 技能的接口契约、实现结构和错误边界审查方法。Hobbes 不是 CLI，技能的 CLI help/man 层不适用；文件长度、函数行数和抽象数量不作为缺陷依据。下文区分已确认缺陷、架构债务、待验证风险和健康设计。

## 只读基线

- 本地 `main`、审计分支基线：`0f7f84d6a32907f343f88cc73fc62fa27e7a1bd5`。
- `origin/main` 及只读 `git ls-remote` 返回：`8e4f103d5edd08482b54adfce10b4b4c0cbf4d4e`；本地领先 2 个提交。
- 开始时主工作区与 context-and-memory worktree 干净；model-settings worktree 仅有未跟踪的依赖链接 `node_modules`，未清理或修改它。
- 原有 worktree：主仓库、`d2b9/Hobbes`、`model-settings/Hobbes`。本轮从已有 `fix/architecture-audit` 创建独立 `/Users/bytedance/.codex/worktrees/architecture-audit/Hobbes`。
- 运行中的 Electron PID 36634，cwd 为 model-settings worktree；没有停止、重启或操纵该应用。仅通过进程句柄确认真实数据库路径为 `/Users/bytedance/Library/Application Support/hobbes/hobbes.sqlite`，没有打开数据库、读取正文或读取模型配置/密钥。
- 完整阅读指定 10 份文件及技能说明。检查 V1–V12 迁移代码、重要提交与兼容测试；未在真实数据库上执行 PRAGMA 或迁移。
- 修改前测试：**568 passed / 6 skipped**。跳过真实 Provider 测试；未使用真实凭据或正文。

## 已确认并修复的 findings

定位行号以下均指 **基线 `0f7f84d`**，便于在修复后保持问题定位稳定。每项置信度均为高；主控亲读对应代码与修复 diff，并结合失败回归或独立合成复现验证。所有项均无需 schema migration，保持既有产品语义；更严格拒绝非法协议属于纠错。

### F01 · P1 · 兼容冲突后保存队列永久报错

- 定位：`src/renderer/src/saveQueue.ts:104`，关联 `src/app/documentService.ts:15`。
- 当前行为与复现：队列持有 rev1，另一次同内容保存生成 rev2；本次兼容重试成功保存 rev3，队列却仅接受 rev1/rev2，后续重试持续失败。
- 风险/模块：已保存正文被误报失败，阻断后续 flush、导出、切项目和关闭；DocumentService → SaveQueue。
- 推荐并实施：接收可信成功响应的单调 revision，同时校验 Document ID、项目、提交内容和整数版本，避免吞掉错误响应。
- 测试：高版本兼容成功、后续保存、错误 ID/项目/内容/回退版本拒绝；`tests/saveQueue.test.ts`。

### F02 · P1 · 旧 Memory 退休条目误删共享文件或阻断启动

- 定位：`src/storage/SqliteMemoryFileStore.ts:323`；分组映射 `src/storage/migrations/index.ts:478`、`:522`；构造传播 `src/storage/SqliteStore.ts:55`。
- 当前行为与复现：V9 每 20 条旧 Memory 共用文件；旧版代码退休一条后重新打开，新版删除整文件，连带其他有效条目；退休两条则重复 delete path，构造失败。
- 风险/模块：低权威 Memory 丢失并可能阻止进入编辑器；兼容协调、Memory store、应用启动。
- 推荐并实施：按 path 聚合，仅移除可唯一定位且正文仍与旧条目精确一致的导入段；保留其他有效段和 Agent 补写。只有纯导入空壳才删除文件/原始索引链接。文件与导入映射处于一个事务，内部保存点支持嵌套。
- 测试：部分/全部退休、Agent 修改、其他文件不变、协调中途失败回滚与重启；`tests/memoryFiles.test.ts`。
- 限制：已改写或定位不唯一的段保持原样；不推断删除，不自动恢复过去已经误删的真实数据。

### F03 · P1 · Stuck 抢占等待期间取消丢失

- 定位：`src/main/ipc.ts:235`，取消入口 `:274`。
- 当前行为与复现：延迟 `beginInteractive`，发送 cancel/discard，再释放等待；请求尚未登记，Stuck 用未取消 signal 启动，交互槽可能残留。
- 风险/模块：取消后仍发送项目上下文、计费或维护 Memory；IPC、Stuck、Cruise。
- 推荐并实施：抢占前登记 request/controller，覆盖完整请求生命周期；取消后等待 workspace 清理再释放 admission；切项目、退出也统一等待。相同项目的内部刷新不额外取消 Stuck。
- 测试：抢占等待中的 cancel/discard/切项目/close；`tests/appIpc.test.ts`。

### F04 · P2 · 中转异常响应逃逸主进程回调

- 定位：`src/main/modelFetch.ts:63`。
- 当前行为与复现：合成 HTTPS 响应 status 600；Node 可接收该状态，`new Response` 抛 RangeError，fetch Promise 不结束，异常逸出回调。
- 风险/模块：模型失败变成主进程未捕获异常，影响写作；relay discovery/probe/runtime transport。
- 推荐并实施：捕获响应转换，验证状态，销毁失败 response 并拒绝安全应用错误，不输出原始响应。
- 测试：600/999 状态无回调逸出、Promise 拒绝、资源销毁；保留 DNS pinning、redirect、TLS 和取消测试；`tests/modelFetch.test.ts`。

### F05 · P2 · 正文搜索平方成本阻塞主进程

- 定位：`src/runtime/projectContext/data.ts:216`、`src/runtime/projectContext/readTools.ts:228`。
- 当前行为与复现：每次命中重复展开完整字符串并从头算码点/段落，先构建全部结果再分页；20,000 个“他”命中约 6.7 秒，即使 limit=1 仍全量处理。
- 风险/模块：评稿/巡航搜索期间阻塞主进程保存和取消；project read tools。
- 推荐并实施：一次建立坐标索引，段落指针单向推进，仅构造当前页 excerpt，额外一个命中判断下一页。
- 测试：有界扫描次数而非脆弱耗时断言，Unicode 大小写/emoji/跨段/跨章分页和 20 万码点完整读取；`tests/projectContext.test.ts`。

### F06 · P2 · DeepSeek 接受终止之后的新工具调用

- 定位：`src/runtime/deepSeekProvider.ts:265`。
- 当前行为与复现：工具 c1 → finish_reason → DONE → 新工具 c2，旧 parser 将两个调用都提交成完整 envelope。
- 风险/模块：违反原子协议边界，尾随工具可执行；DeepSeek parser、Runtime tools。
- 推荐并实施：拒绝 DONE 后数据、重复终止及 finish_reason 后新内容，保留合法 usage-only 尾帧。
- 测试：同/跨 chunk 尾随文本、工具、重复终止、合法 usage，失败无 assistant Journal/工具执行；`tests/deepSeekProvider.test.ts`。

### F07 · P2 · Journal 失败产生同 callId 的双结果

- 定位：`src/runtime/runtimeTools.ts:138`。
- 当前行为与复现：工具成功后先加入 ok result，Journal append 抛错进入工具异常分支，再加入 error result。
- 风险/模块：协议重复、已提交 Memory 被误描述成工具失败；Runtime executor、Journal。
- 推荐并实施：已发布结果后，Journal/publication 失败独立终止 Invocation，不产生第二个结果或继续调用 Provider。
- 测试：成功后 append 失败、错误结果 append 失败、写入后抛错、工具只执行一次；`tests/runtime.test.ts`。

### F08 · P2 · Stuck 两轮 difficulty 上限不一致

- 定位：`src/runtime/stuckTasks.ts:24`；首轮 `:17`、IPC `src/shared/ipc.ts:110`。
- 当前行为与复现：首轮接受 4,001–20,000 字 difficulty，作答后第二轮 4,000 上限必然拒绝。
- 风险/模块：合法交流走到中途无法完成；Stuck task contract。
- 推荐并实施：两轮共用既有 20,000 上限。
- 测试：4,001/20,000 完整两轮、20,001 入口拒绝；`tests/runtimeStuck.test.ts`。

### F09 · P1 · 章节结构响应回退本地编辑快照

- 定位：`src/renderer/src/App.tsx:419`、`:687`。
- 当前行为与复现：延迟新建/恢复章节响应，继续编辑或完成 autosave，再释放旧全量快照；React buffer/title/revision 被覆盖，clean queue 也可能被旧版本重设。Tiptap 不会即时同步旧 content prop，但重挂载或后续保存可暴露回退。
- 风险/模块：作者内容丢失或冲突，章节操作、App、SaveQueue。
- 推荐并实施：只合并结构字段，保留最新正文和标题；仅跟踪新章；整个应用步骤检查项目 epoch 与 structure revision，处理 create/rename 乱序。
- 测试：延迟 create/restore、期间编辑/保存、同项目重开、旧结构晚到及新章可保存；`tests/rendererLifecycle.test.ts`。

### F10 · P1 · 离开项目的 flush 后仍可输入

- 定位：`src/renderer/src/App.tsx:360`。
- 当前行为与复现：flush 完成，等待 cancelCruise/listProjects 时继续输入，随后从列表新建项目；applyProject 释放队列清除 debounce，丢掉新输入。
- 风险/模块：项目交接丢稿；App、SaveQueue。
- 推荐并实施：交接开始即取得同步锁并冻结写作区，flush/等待完成才切换；失败恢复编辑，阻止过期回调。
- 测试：交接冻结、失败释放与继续保存；`tests/rendererLifecycle.test.ts`。DOM inert/IME 效果另列人工验收。

### F11 · P1 · Stuck 保存迟到污染新项目

- 定位：`src/renderer/src/stuck/useStuckSession.ts:139`、`src/renderer/src/App.tsx:286`。
- 当前行为与复现：延迟 saveStuck，切换项目后响应调用 onSaved，把旧项目批注加入新 data 并将 activeId 指向旧章。
- 风险/模块：跨项目 UI 数据污染、写作界面异常；Stuck hook、App。
- 推荐并实施：保存绑定 session epoch，项目切换/放弃后忽略迟到结果，App 再检查项目归属。
- 测试：延迟 save 后切项目不触发旧 onSaved；`tests/rendererLifecycle.test.ts`。

### F12 · P2 · StoryInfo 保存中继续输入被关闭丢弃

- 定位：`src/renderer/src/story/StoryInfoDialog.tsx:21`。
- 当前行为与复现：延迟 onSave，编辑新标题/描述，原请求完成无条件关闭，丢弃新草稿。
- 风险/模块：作者 StoryInfo 丢失；dialog、App。
- 推荐并实施：对比提交值和最新草稿；有新编辑则保持打开和 dirty，卸载后不触发关闭回调。
- 测试：deferred save 中继续编辑与后续重试；`tests/rendererLifecycle.test.ts`。

### F13 · P2 · Renderer flush 中取消后仍启动 Stuck

- 定位：`src/renderer/src/App.tsx:280`、`src/renderer/src/stuck/useStuckSession.ts:78`。
- 当前行为与复现：开始 Stuck 等待正文保存，作者放弃时主进程尚无 request；flush 完成仍发 startStuck。
- 风险/模块：取消后意外发送上下文和计费；App/hook，不同于 F03 主进程抢占窗口。
- 推荐并实施：AbortSignal 穿过 Renderer flush，发 IPC 前检查；项目交接也阻断读任务的迟到启动。
- 测试：延迟保存→取消→放行，不调用 startStuck；`tests/rendererLifecycle.test.ts`。

### F14 · P1 · 巡航失败传播到正文保存与打开

- 定位：`src/main/ipc.ts:129`、`:116`；`src/app/cruise.ts:70`、`:127`、`:202`。
- 当前行为与复现：正文已持久化，cruise 状态写入失败使 save IPC 抛错；activate 状态失败也阻止 openProject 返回。计时器中的同类失败可能成为未处理 rejection。
- 风险/模块：辅助 AI 状态阻断主写作路径；CruiseController、main IPC。
- 推荐并实施：调度/状态/observer/debug 错误在巡航内部隔离；失败关闭本项目计时器，后续正常触发再尝试，保护正文保存事实。
- 测试：真实 DocumentService+CruiseController 注入状态写失败，正文仍成功且可打开；timer snapshot 失败不自重试，observer 失败不影响交互；`tests/appIpc.test.ts`、`tests/cruise.test.ts`。

### F15 · P1 · 新建项目迟到响应释放另一个项目的 dirty queue

- 定位：`src/renderer/src/App.tsx:348`（基线项目列表 onCreate）。独立最终复审发现。
- 当前行为与复现：点击新建并延迟响应→点击打开已有项目→输入正文未到 debounce→新建结果无条件 applyProject，旧 queue 被释放。
- 风险/模块：未保存稿件丢失；ProjectList 回调、App、SaveQueue。
- 推荐并实施：新建项目同样同步取得 transition 锁，显示加载态，成功检查 epoch；失败回列表并释放锁。
- 测试：创建与打开交错、重复点击、成功后可保存、失败后可重新打开；新增 2 条 `tests/rendererLifecycle.test.ts`，旧代码均失败。两路终审已复核关闭此项。

## 暂缓、债务与健康设计

**D01 · 已确认 P2，高置信，作者明确暂缓。** `src/renderer/src/review/useReviewSession.ts:114` 切项目清空未保存 result；`src/app/runtimeReview.ts:115` 的 list 仅列已持久报告。保存失败的候选仍留 main 的 unsaved map，但重新打开项目没有重试入口。复现：报告保存失败→切项目→返回。风险为未保存 AI 报告暂时不可见、崩溃时丢失；正文不受影响，正常退出会再 flush。建议以后让当前会话的未保存报告随项目恢复并提供重试，测试该路径；不需要 schema migration，但改变结果生命周期。作者 2026-09-25 明确回复“本轮只记录，暂不改变交互”，未实施。

**D02 · 有证据的文档债务，已澄清。** 四家新 native adapters 的 `base.ts:45` 使用全请求 UTF-8 字节上界，没有 DeepSeek 的 usage anchor 增量策略。估算保守，不是越界发送漏洞。本轮把 architecture/runtime 文档的适用范围写清，没有扩建 token 计量系统。

**D03 · 历史描述，未作为当前要求改造。** review/cruise 设计早期的 Memory 8/32/256 KiB、64 files 已由当前 agent-memory/domain 的 32/128 KiB、2 MiB、256 files 取代；status 已说明 DeepSeek 120/300 秒与新 adapters 60/60 秒的不同默认值。历史验收次数和设计顺序不覆盖当前文档及明确用户修订。保护的 `vision.md` 原样保留。

健康设计不建议修改：Renderer 无 SQLite/文件系统/任意网络/已保存 key 读取能力；sender+mainFrame IPC 与 sandbox/CSP 生效；safeStorage 无明文 fallback，settings CAS/原子发布、精确 endpoint trust、no-key、DNS socket pinning、不转发重定向均成立；运行 Invocation 冻结 Provider，Stuck 第二轮作为新 Invocation 使用新配置；probe 不读取项目。正文只能由作者编辑或明确确认路径写入。Memory staging/OCC、只读 review、不可变快照、完整新工具结果、原子 compaction 和短期 Journal/内容无关 Audit 均保留。

## 验证与场景覆盖

最终自动 gate：**619 passed / 6 skipped（较基线新增 51 项）**，52 个测试文件通过、1 个手动文件跳过；`npm run typecheck`、`npm run lint`、`npm run build`、`git diff --check` 全通过。第一轮终审前为 617，通过后补 F15 两条，再次完整运行为 619。无真实 Provider 请求。

- Runtime/Provider：五家 synthetic adapter contracts、完整工具链、terminal/repair、401/402/429/5xx、retry、取消、idle/malformed SSE、reasoning/opaque、Journal/Audit/Renderer 隐私、语义压缩；包含原有覆盖和本轮终止/Journal回归。
- 模型设置：完整 suite 继续覆盖合成 safeStorage、旧配置迁移、权限/link、CAS、取消/发布、配置切换/巡航准入、Renderer 无 key 返回；本轮只改 transport 异常边界。
- 存储：迁移 fixtures、失败回滚、quick_check/foreign_key_check、Memory OCC/clear、重启持久化、Recovery/并发保存、旧项目与导出 revision 保持；新增旧 Memory 部分退休和事务中途失败。
- 长稿件：40 章 × 5,000 中文字加非 BMP/emoji 尾标，TXT/Markdown/DOCX 均保留 40 个尾标，合成导出约 75ms；20 万码点完整读取约 19ms，分页常见字搜索约 5ms。独立合成测量的 20,000 全命中搜索从约 6,695ms 降至 165ms；这些不是端到端 UI 或 Provider 性能承诺。
- Renderer：实际 App/hook/component 回调 harness 验证延迟结构回复、项目交接、保存新输入、取消和 epoch；沿现有 MemoryRefresh/review/model panel 测试核对刷新、clear、报告保存和设置脏状态。
- 重点跨模块场景 1–5、7–11、14–15 通过相关合成测试和调用链核验；场景 6 的报告持久化/重启路径已测，保存失败后跨项目入口问题为 D01；场景 12 通过临时数据库迁移与回滚 fixtures；场景 13 通过上述长稿件合成实验。
- 审计阶段三个只读 agent 分别覆盖 Runtime、安全、存储，随后独立 Renderer 审计；主控负责整体边界和逐项复核。实施按不重叠文件分配。两名新的只读终审 agent 分别复核边界与 Renderer；F15 修复后再次复审，均无新 P0–P2。

## 残余风险与审计完成时的 Git 状态

不宣称完成真实 OS safeStorage、各 Provider 实际账户/区域、真实模型长上下文 compaction 或跨平台验收。轻量 harness 不能证明实际 React batching、DOM inert、Tiptap 焦点、IME 和系统关闭事件的全部行为；本轮未启动额外 Electron 操作真实应用，仍需独立临时 userData 下人工 UI 验收。已改写 legacy 段的保守保留与 D01 同上。

修复保留 SQLite V12，不改变数据库 schema 或权限，没有恢复/修改真实用户数据库；没有编辑真实 API key、模型设置或受保护的 vision。构建产物及本 worktree 的依赖链接目录均被忽略。

工作分支 `fix/architecture-audit`，HEAD 仍为 `0f7f84d`。改动均未提交；未合并、未推送、未清理其他 worktree。变更文件如下：

- 生产：`src/app/cruise.ts`；`src/main/ipc.ts`、`modelFetch.ts`；`src/renderer/src/App.tsx`、`saveQueue.ts`、`story/StoryInfoDialog.tsx`、`stuck/useStuckSession.ts`；`src/runtime/deepSeekProvider.ts`、`runtimeTools.ts`、`stuckTasks.ts`、`projectContext/data.ts`、`projectContext/readTools.ts`；`src/storage/SqliteMemoryFileStore.ts`。
- 测试：`tests/appIpc.test.ts`、`rendererLifecycle.test.ts`（新增）；`cruise.test.ts`、`deepSeekProvider.test.ts`、`memoryFiles.test.ts`、`modelFetch.test.ts`、`projectContext.test.ts`、`runtime.test.ts`、`runtimeStuck.test.ts`、`saveQueue.test.ts`。
- 文档：本报告，以及 `docs/README.md`、`architecture.md`、`agent-runtime.md`、`status.md`。

## 作者验收与后续授权

审计完成后，作者关闭旧进程，并明确要求用原数据库及现有模型配置启动修复版。应用已按该授权启动，作者体验后接受，并进一步明确授权提交、合入 main 和推送 GitHub。上文“未启动额外 Electron”“未提交/合并/推送”记录的是审计完成时状态；后续授权不改变审计结论或未覆盖的人工验收范围。真实数据库与凭据不进入版本控制。
