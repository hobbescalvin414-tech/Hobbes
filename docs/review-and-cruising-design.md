# 尖锐审查与巡航设计

> 状态：巡航底座与 Memory 巡航已实现。2026-09-13 用户修订尖锐审查为轻量互动，见第 18 节；第 16 节保留为早期设计记录，不作为本轮实现要求。
>
> 本文档不能覆盖 `vision.md` 的长期产品宪章。当前实现状态仍以 `product.md`、`architecture.md`、`agent-runtime.md`、`agent-memory.md` 和 `status.md` 为准。

## 1. 目标

Hobbes 的 Agent 工作分为两类：

```text
交互
  作者主动叫住 Hobbes
  当前包括 Stuck，未来包括尖锐审查
  优先响应，产出明确结果

巡航
  Hobbes 在后台做自己的事
  由应用节制调度
  默认关闭
  可被交互抢占
```

两类工作仍属于同一个稳定 Hobbes。它们不是多个角色或多 Agent 产品。

永久边界：

- 正文始终是中心；
- AI 不得直接修改正文；
- 当前作者输入、StoryInfo、作者标签和正文证据高于派生视图与 Memory；
- Provider、巡航、Memory 或报告失败不能影响编辑和保存；
- 调度属于应用，Agent 不得自行循环；
- 第一版不引入 MCP、产品级多 Agent、云同步、移动端、embeddings 或知识图谱。

## 2. 交付顺序

```text
巡航底座
  -> 安静的 Memory 维护巡航
  -> 《湖》真实使用验收
  -> 人物、线索、读者心智等独立巡航任务
  -> 尖锐审查
  -> 根据真实体验评估陪伴巡航与 AI 评论
```

巡航底座和尖锐审查不在同一个实现增量中。

本次获准实现的范围只有：

1. 项目级巡航设置；
2. 应用层 Cruise Controller；
3. 可抢占的短 Invocation 调度；
4. 静态巡航任务注册缺口；
5. Memory 整体维护任务；
6. Hobbes 漫画形象区域和低注意力状态文字；
7. 取消、失败、隐私、费用和并发测试。

## 3. 第一版巡航产品

第一版只提供：

```text
关闭（默认）
安静巡航
```

不展示尚未实现的“陪伴巡航”。

安静巡航可以读取当前项目的活动正文、StoryInfo、活动作者标签和 Project Memory，并整理、纠正或删除 Memory。它不会：

- 生成 AI 文边评论；
- 自动生成审查报告；
- 弹出通知；
- 自动打开面板；
- 修改正文、StoryInfo 或作者标签；
- 读取废稿、recovery 或其他项目。

## 4. Hobbes 的常驻形象

Hobbes 的漫画形象位于项目与章节导航所在的左侧栏顶部，而不是右侧 Hobbes 面板。

布局：

```text
左侧栏顶部
  接近侧栏宽度的漫画形象
  左下角一行小字：Hobbes 当前正在做什么

其下
  所有项目
  项目标题
  章节导航
  废稿箱
```

作者已于 2026-09-13 提供四张正式展示图，分别用于整理／写作、阅读、思考、打盹。原图保留在仓库，展示使用去除棋盘格背景的小尺寸透明图。主动交互优先于巡航状态；图片与文字均由实际任务事件驱动。

Hobbes 始终存在。关闭巡航不会隐藏角色。

建议状态文案：

```text
关闭或空闲
  Hobbes 正在打盹。

阅读
  Hobbes 正在重读你刚写下的部分……

关联旧理解
  Hobbes 想起前面的一条线索……

维护 Memory
  Hobbes 正在整理他对故事的理解……

长时间工作
  Hobbes 还在琢磨……

交互抢占
  Hobbes 放下手里的事，先听你说。

交互结束
  Hobbes 又回去接着读了……
```

文案要求：

- 主语必须是 Hobbes；
- 只显示一行小字；
- 由真实应用或 Runtime 事件驱动；
- 不暴露工具名、Provider、token、推理或协议状态；
- 不使用持续抢眼动画；
- 巡航关闭和巡航开启但空闲都可以显示“正在打盹”，开关本身表达是否允许后台工作。

## 5. 巡航会话与任务

每个项目最多存在一个巡航会话，同一时刻最多运行其中一个巡航 Invocation。

一个巡航会话可以依次处理多个方面：

```text
Cruise Controller
  -> Memory Maintenance Invocation
  -> 冷却与准入检查
  -> Future Relationship Invocation
  -> 冷却与准入检查
  -> Future Clue Invocation
```

第一版只注册 Memory Maintenance。人物、线索和读者心智仅保留静态代码扩展点，不实现数据模型或 UI。

### 5.1 静态扩展点

巡航任务由应用代码静态注册。推荐等价接口：

```ts
type CruiseTask = {
  id: string;
  version: number;
  activityKey: string;
  shouldRun(input: {
    project: ProjectData;
    lastRun?: CruiseTaskState;
  }): boolean;
  run(input: {
    project: ProjectData;
    signal: AbortSignal;
  }): Promise<CruiseTaskResult>;
};
```

首版注册表：

```ts
const cruiseTasks = [memoryMaintenanceTask];
```

未来可以静态追加任务，但不建设：

- 动态插件；
- 工作流 DSL；
- 任务依赖图；
- 模型自行创建任务；
- Agent 自行调度下一任务。

每项任务完成后，应用重新检查条件并从静态任务表选择下一项。

## 6. Invocation 与上下文

一次 Invocation 只完成一个方面的维护工作，并原子提交自己的结果。

每个 Invocation 都重新读取持久状态、创建快照并组装上下文：

```text
读取最新项目
  -> 创建不可变快照
  -> 组装上下文
  -> 启动 Invocation
```

Hobbes 不实现应用层上下文复用，不恢复被取消 Invocation 的：

- 隐藏推理；
- Provider continuation；
- canonical conversation；
- 未提交 workspace。

Provider 自动 context cache 可以透明生效，但正确性、调度和产品成本承诺都不依赖缓存命中。

作者继续写作和保存不会取消已运行的巡航。巡航继续使用自己的不可变快照，且不能阻塞后续正文保存。下一次 Invocation 再读取新版本。

巡航只读取已经成功保存的正文，不读取 Renderer 中尚未持久化的编辑缓冲。

## 7. 交互抢占

Stuck 和未来尖锐审查属于 interactive work。作者主动启动交互时，交互抢占巡航。

```text
关闭新巡航准入
  -> 取消当前巡航 Invocation
  -> 等待 Runtime 与 Memory workspace 完成清理
  -> 保留已完成的原子提交
  -> 丢弃未提交 workspace
  -> 读取最新持久状态
  -> 创建交互快照
  -> 启动交互
```

交互结束后：

```text
重新读取最新项目
  -> 重新判断当前最值得执行的巡航任务
  -> 创建新的巡航 Invocation
```

产品上表现为 Hobbes 放下手里的事听作者说话，之后再回去工作。技术上不恢复旧 Agent 会话。

### 7.1 提交竞态

如果巡航恰好在抢占发生时提交 Memory，最终只能出现两个结果之一：

1. 提交完整成功，交互快照包含该提交；
2. 提交未发生，整个 staged change set 被丢弃。

不能出现部分提交，也不能在交互快照完成后让旧巡航继续提交。

正常产品路径通过交互抢占避免 interactive 和 cruising 同时写 Memory。现有 Memory OCC 继续作为防御性保障，而不是日常合并机制。

## 8. Memory Maintenance Task

整个 Project Memory 维护算一个巡航方面，并在一个 Invocation 内完成。

```text
Memory Maintenance Invocation
  -> 检查整个 Memory 目录的有界元数据
  -> 读取必要文件
  -> 根据最新作者工作区校验旧理解
  -> 新增、编辑、合并或删除多个文件
  -> 原子提交一个 change set
  -> 结束
```

任务可以修改多个相关文件，但仍受现有 Memory 限制：

- `MEMORY.md` 8 KiB；
- 单个主题文件 32 KiB；
- 目录总计 256 KiB；
- 最多 64 个活动文件；
- 文件 revision 与 directory generation；
- invocation-private staging；
- 原子多文件提交。

Memory Prompt 同时修正真实写作中暴露的语义问题：

- 不保存“待确认”“待追问”或任务 TODO；
- 可以保存有依据但带不确定性的作品理解；
- 不确定性必须表达为具体观察及依据，而不是流程占位符；
- 无法形成完整理解时宁可不写；
- Prompt 调整必须有回归测试。

Memory 任务允许 `no-change` 和 `deferred`。它不能为了检查完整目录而无限阅读或运行。

最终任务状态由应用根据实际 Memory commit 结果判定，不能由模型自行宣称已经修改 Memory。

## 9. 调度

调度位于 Electron 主进程的应用层，不进入 Runtime 主循环。

首次启动条件：

- 当前项目已开启安静巡航；
- 本次写作会话发生过成功正文保存；
- 作者已进入稳定停顿；
- 当前没有 interactive work；
- 当前没有 recovery 或保存失败；
- 当前项目没有运行中的巡航 Invocation；
- 冷却和预算允许；
- 系统未锁屏、休眠或处于不适合后台工作的状态。

任务结束后，应用必须再次执行全部准入检查，不能由任务直接启动下一任务。

第一版：

- 使用内存调度器；
- 项目设置与任务 checkpoint 持久化；
- 不恢复崩溃前的 Invocation；
- 不补跑应用关闭期间错过的任务；
- 不立即循环重试失败任务；
- 每次启动均创建新快照；
- 时间、次数和上下文上限使用集中命名常量并通过注入时钟测试；
- 初始数值属于可调整实现参数，不升级为长期产品承诺。

## 10. 应用状态

建议应用层巡航状态：

```text
disabled
idle
waiting
running
preempting
succeeded
no-change
cancelled
failed
deferred
```

模型不直接声明这些状态。应用根据：

- 调度准入；
- Runtime completion；
- cancellation；
- Memory commit；
- Provider 或 persistence error；

确定状态并映射为作者可见文案。

## 11. 存储方向

第一版使用独立、可回滚的 additive migration。建议等价数据：

```text
project_cruise_settings
  project_id
  mode                    -- off | quiet
  updated_at

project_cruise_state
  project_id
  last_status
  last_started_at
  last_completed_at
  next_eligible_at
  session_run_count

project_cruise_task_state
  project_id
  task_id
  task_version
  last_source_fingerprint
  last_status
  last_started_at
  last_completed_at
```

不持久化：

- Provider continuation；
- 隐藏推理；
- 未提交 workspace；
- 整个巡航任务队列；
- 应用关闭期间的补跑计划。

Migration 必须遵守现有安全要求：

- `VACUUM INTO` 预迁移备份；
- transaction；
- `foreign_key_check`；
- `quick_check`；
- MemoryStore 与 SQLite adapter 行为一致；
- 不修改正文 JSON、revision、标签或既有 Memory。

## 12. IPC 与 UI

预期窄接口：

```text
getCruiseSettings
updateCruiseSettings
getCruiseStatus
cancelCruise
onCruiseStatus
```

Renderer 不接收：

- Runtime diagnostics；
- Provider 请求体；
- Memory conflict internals；
- token 明细；
- 工具参数；
- 模型推理。

巡航开关可以放在现有 Hobbes 入口或项目设置中；常驻形象与状态文字位于左侧栏顶部。

## 13. 费用与隐私

首次开启安静巡航前，应让作者理解：

- 使用哪个外部 Provider 和模型；
- 会发送活动正文、StoryInfo、活动作者标签和相关 Project Memory；
- 不发送废稿、recovery、其他项目、UI 偏好或 API key；
- Provider 可能缓存或保留输入；
- 巡航会产生额外费用；
- 关闭巡航会取消当前任务并阻止新请求。

第一版控制成本的主要方式：

- 运行次数限制；
- 冷却时间；
- 上下文范围；
- 工具轮次；
- 输出上限；
- 现有 Runtime usage 与 Audit 记录。

不实现运行中的严格美元熔断。Provider pricing 可用时可以记录估算成本，但价格不能作为永久硬编码产品事实。

## 14. 取消与失败

- 关闭巡航：取消 queued 和 running work；
- 项目切换：取消旧项目巡航；
- 应用退出：取消运行任务并丢弃未提交 workspace；
- 作者继续写作：不取消巡航；
- 作者启动交互：抢占巡航；
- Provider 取消或失败：不提交 staged Memory；
- Memory 失败：不影响编辑和保存；
- 已原子提交的 Memory 不因稍后收到取消而回滚；
- 失败不弹出阻断写作的对话框；
- 失败后等待下一次正常调度机会。

## 15. 验证

### 15.1 调度

- 默认关闭时不产生 Provider 请求；
- 只有成功保存后的稳定停顿可以启动；
- interactive work 存在时不启动；
- 每项任务完成后重新检查条件；
- 冷却、次数和时钟行为可确定测试；
- 不形成无限循环；
- 重启后不补跑旧 Invocation。

### 15.2 抢占

- Stuck 启动前阻止新巡航；
- 运行巡航被取消并完成清理；
- 未提交 workspace 被丢弃；
- 已完成原子提交进入交互快照；
- 旧巡航不能在交互快照后迟到提交；
- 交互结束后使用新快照重新调度。

### 15.3 Memory

- 一个 Invocation 可以原子修改多个 Memory 文件；
- 没有部分提交；
- `no-change` 不制造伪更新；
- `deferred` 明确表示没有提交；
- 不保存任务 TODO、待确认或待追问状态；
- 当前作者输入覆盖旧 Memory；
- 废稿和其他项目不能进入上下文；
- 取消、Provider 失败和 persistence 失败不改变 Memory。

### 15.4 写作隔离

- 巡航运行时正文仍可编辑和保存；
- 巡航读取冻结快照；
- 后续保存不会突变当前 Invocation 上下文；
- 巡航状态 UI 不抢焦点、不改变选区、不打开侧栏；
- 没有 Provider 配置时写作仍正常工作。

### 15.5 《湖》验收

- 新写入玄相关内容后，巡航能更新相关长期理解；
- 隐藏死亡结局仍被表达为带权威来源的理解；
- 水、车铃与时间等观察不会被无依据地升级为作者事实；
- Memory 不留下“以后问作者”之类流程 TODO；
- 运行中启动 Stuck，巡航安全停止，Stuck 看到最新已提交 Memory；
- Stuck 完成后，新巡航从最新正文和 Memory 重新开始；
- 整个过程不阻塞正文保存。

## 16. 尖锐审查：后续设计

尖锐审查是类似 Stuck 的独立交互，不属于巡航。

作者可以选择当前章节或全文，并可提供审查主题，也可以不提供。没有主题时，Hobbes 自己寻找最关键、最值得反对作者的问题。

结果是一篇完整评论，而不是评分表：

```text
标题
核心判断
连续评论正文
少量可跳转正文证据
一个回到正文的修改方向
```

它可以尖锐、明确反对作者并指出设计没有奏效，但不能羞辱、裁判文学价值、冒充权威或自动修改正文。

长报告不使用一个混合所有字段的巨型 terminal payload。未来应使用有界 review-section actions，由应用校验引用、组装并原子持久化报告。

报告是 AI-owned project understanding，不是作者标签。报告自身保存长期证据引用，不能依赖 24 小时后清理的 Journal、Evidence 或 ContentRefs。

尖锐审查不进入本次实现范围。

## 17. 明确不做

- 陪伴巡航；
- AI 文边评论；
- 自动审查报告；
- 人物、线索或读者心智数据模型；
- 派生视图之间的依赖图；
- 全局派生内容版本；
- 长期运行或无限循环 Agent；
- 恢复崩溃前的 Provider 会话；
- 应用层 Agent 上下文复用；
- 自动正文修改；
- 联网搜索；
- 跨项目理解；
- MCP、产品级多 Agent、云同步、移动端、embeddings 或知识图谱。


## 18. 2026-09-13 明确产品修订

用户决定本轮实现正文读取工具重构、统一功能侧边栏、尖锐审查互动与轻量稿件导出；用户备份暂不做。长期愿景仍由 `vision.md` 保留，不作修改。

尖锐审查像“卡住了”一样属于一次互动，不在本轮建设报告历史库、独立长期证据存储或 V12。评论自由组织，六部分只作为 Prompt 示例；可重审或结束交流。Memory 只读。范围包含全文、当前章节和选定章节；可自由读取同项目前后文，程序不以覆盖率或额外预算门槛限制判断。来源快照与评论保留在本次互动中，关闭侧栏不会丢失，切换项目或重启后不恢复。

读取能力收敛为全文元数据、章节元数据、一次性全文、一次性整章和自然段范围。自然段每章从 1 编号、起止包含两端；空段与标题不编号，引用/列表内段落计入，段内换行不拆段。移除正文读取的字符截取与续读 cursor。System Prompt 鼓励充分使用上下文、按需重读，不因节省上下文过早下结论。

功能收束到一个侧边栏入口，不在主写作区罗列。DOCX、Markdown、纯文本导出默认只有活动正文和章节标题，其他作者信息显式附加；不包含废稿、Recovery、Memory 或本次审查结果。

当前 Journal 保留期是七天；第 16 节的 24 小时说法已被当前实现取代。

## 19. 2026-09-13 实际使用后的修订：报告历史与段号

作者发现“结束这次交流”后无法再找回审查结果，明确要求保存全部历史报告，并按标题折叠查看。因此第 18 节中不建设报告历史、结果不跨重启的决定由本节取代。Hobbes 在 Prompt 指导下为每篇报告写简短标题；正文仍自由组织。生成成功后自动保存，结束仅收起当前互动，历史报告保留；重新审查增加新报告。报告保存失败保留结果供重试，不影响写作。

本增量使用 V12 additive migration 存储独立报告及来源元数据，保留已有作者正文和 Memory。已完成且仍保留在 Journal 中的旧审查结果可以按原文转存，旧结果使用日期标题，不因升级重新调用模型。新报告自行保留正文中的引用和来源版本，不依赖临时 Journal。

编辑器为每个非空自然段显示纸黄色小数字，位置在文字左上侧，每章从 1 编号，与工具一致。编号是纯显示 decoration，不写入、复制或导出正文。尖锐审查控件采用与“卡住了”一致的圆角样式。

## 20. 2026-09-13 报告修订交互

作者指出“重新审一遍”与结束后重开重复，要求改成根据新输入的意见修改或重写当前报告。结果页改为修订意见输入框与“按意见修订报告”；Hobbes 收到完整旧报告及来源版本、新作者意见和最新保存的作品快照。旧报告标记为 AI 判断，作者新意见是当前作者输入。模型自行决定局部调整还是整体重写，按需使用原有读取工具，返回完整标题与修订稿，不新增修改文档工具。

修订沿用原报告范围，与当前导航章节无关；新稿成为当前报告，自动新增到历史，旧稿保留。历史报告也可选择继续修订。取消或失败保留旧稿和输入意见。结束交流后才回到独立新审查入口。本增量复用 V12 存储，不新增迁移或 Memory 写入。

## 21. 2026-09-13 作者确认的界面命名

“尖锐审查”对作者展示为“评稿”，小字为“听Hobbes谈谈作品面对的问题”；“巡航”入口展示为“唤醒 Hobbes”；“写作显示”改为“阅读与排版”。沿用原有任务行为与权限，系统原生下拉列表改为页内控件。
