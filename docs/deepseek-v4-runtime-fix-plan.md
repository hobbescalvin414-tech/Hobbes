# DeepSeek V4 Thinking Runtime 修正方案

- Status: Implemented candidate; verification recorded in `status.md`
- Scope: DeepSeek V4 Pro Thinking + Tool Calling、Stuck 运行循环和无内容进度
- Excludes: token 预算调整、单纯延长请求 deadline、自动重试掩盖失败、其他 reasoning Provider 抽象

## 目标

修复以下组合问题，而不是仅改变一个 timeout 数字：

1. DeepSeek 正在持续生成时，60 秒完整响应 deadline 会把活跃请求误判为超时。
2. adapter 在完整 SSE 结束后才向 Runtime 交付事件，Renderer 无法区分等待、推理和真正停滞。
3. DeepSeek V4 Thinking 只能使用 `auto`，模型可能先调用普通工具，也可能返回纯文字；Runtime 必须可靠地引导它最终调用 primary terminal。
4. Memory 应被温和提醒和机会式维护，但不能成为 primary result 的强制前置步骤。

本轮不改变 token 计算、上下文窗口、输出 token 上限、上下文压缩或 manuscript admission。

## 已确认事实

- DeepSeek V4 Pro Thinking 下，Provider 原生接受 `auto`/`none`，拒绝 `required` 和 specific tool choice。
- canonical `required` 与 specific 仍由 Runtime 保持；adapter 分别映射为 `auto`，specific fallback 只暴露目标工具。
- production-shaped 合成请求的响应头和首 chunk 很快，生成期间持续有 SSE 数据；问题不是单纯的首字节延迟。
- 当前 60 秒是单个 Provider request 从发送到完整 SSE 结束的绝对 deadline。
- 当前 adapter 缓存完整 attempt，因此活跃流在完成前不会产生 Runtime activity，usage 也可能在超时时保持 0。
- 真实请求已经证明 DeepSeek 可以在后续轮次接受上一轮 `reasoning_content` 并正常结束，没有 continuation 损坏证据。

## 参考 Claude 后采用与拒绝的做法

参考 Claude Code 2.1.88 的流式实现，只采用与当前问题直接相关的模式：

- 请求建立与流 idle 分开计时；
- 每个流事件刷新 idle watchdog；
- 响应头、首 chunk、流进展、完成和 usage 分开观测；
- thinking、text 和 tool call 在 Provider 层累计，完整后才提交语义结果。

不采用以下行为：

- 不把 reasoning delta 发送给 Renderer 或记录到 Audit；
- 不照搬 600 秒完整请求 timeout；
- 不做 streaming 到 non-streaming fallback；
- 不在不完整 tool block 到达时提前执行工具；
- 不引入 Claude thinking signature、OpenAI Responses 或 Gemini thought signature 抽象。

## 设计一：重构 SSE 生命周期

### 边界

保留现有 `ProviderAdapter` 和完整 canonical response 协议，但把 `deepSeekProvider.ts` 内部拆成两个职责：

```text
SSE transport
  -> 读取响应头和原始 chunk
  -> 解析完整 SSE frame
  -> 汇报无内容进度

DeepSeek attempt accumulator
  -> 累计 reasoning/text/tool/usage/finish reason
  -> 校验 [DONE] 和完整 block
  -> 一次性交付 ProviderEvent 序列
```

可新增一个简单的 `src/runtime/sse.ts`，只负责 SSE transport，不引入通用 Provider 插件框架。

### Timeout 语义

删除“完整响应必须在 60 秒内结束”的规则，只保留：

- `responseStartTimeoutMs`：等待响应头以及流开始；
- `streamIdleTimeoutMs`：等待下一个 chunk，每次收到 chunk 后重新计时。

初始值可继续使用 60 秒，但含义变为“连续 60 秒没有进展”，而不是“完整 reasoning 必须在 60 秒内结束”。不新增 hard safety fuse；长时间但持续活跃的生成由用户取消和 Provider 输出限制约束。

### Retry 语义

- 请求尚未建立、没有收到响应头时，连接类网络错误可沿用有限重试。429 和可重试 5xx 保留各自规范化错误类别，但因为响应头已经到达，不进行透明重试。
- 收到响应头或任意 SSE 数据后，不进行透明自动重试。
- idle timeout、流截断、缺少 `[DONE]`、非法 JSON 或 block 不完整时，本 attempt 失败；partial reasoning 和 partial tool call 不进入 canonical history。
- 不恢复“60 秒 attempt 后自动重试、共享总预算”的实验补丁。

## 设计二：内容无关的 Hobbes 动作

Provider transport 向 Runtime 提供非持久化 progress：

```ts
type ProviderProgress =
  | { phase: "waiting"; elapsedMs: number }
  | { phase: "reasoning"; elapsedMs: number; chunks: number; frames: number }
  | { phase: "responding"; elapsedMs: number; chunks: number; frames: number }
  | { phase: "completed"; elapsedMs: number; chunks: number; frames: number };
```

其中：

- `waiting` 表示请求已经发送、尚未收到可解析的模型内容；
- `reasoning` 只表示收到了 reasoning 类型的 delta，不包含其内容；
- `responding` 表示收到 text 或 tool-call 类型的 delta，不包含文字、工具参数或原始 body；
- heartbeat 应节流，例如每秒最多一次；
- progress 默认不写 Execution Journal 或 Audit；完成或失败时可以在内容无关诊断中汇总时间、chunk/frame 数和状态。

Stuck activity 映射：

| Provider 状态 | Renderer 文案 |
| --- | --- |
| waiting | Hobbes 正在思考 |
| reasoning | Hobbes 正在冥思苦想 |
| responding | Hobbes 正在整理思路 |
| tool requested | 沿用当前具体阅读、批注和 Memory 动作文案 |

每个 progress heartbeat 都刷新 `StuckActivityProjector` 的 quiet timer。只有连续没有 Provider progress、tool activity 或 context activity 时，才显示“打瞌睡”。

## 设计三：显式 Runtime turn 状态

Runtime 使用简单状态，而不是仅根据全局第八轮阈值推断：

```text
exploring
  -> primary terminal: completed
  -> ordinary tools: execute and continue exploring
  -> prose only: finalizing
  -> tool-turn threshold reached: finalizing

finalizing
  -> expose only primary terminal
  -> valid terminal: completed
  -> prose/invalid call: bounded terminal repair
```

### 轮次策略

为 `TaskProfile` 增加明确但宽松的工具轮配置：

```ts
turns: {
  maxToolTurns: 16,
  maxTerminalAttempts: 3,
  proseResponse: "finalize"
}
```

- `maxToolTurns` 统计包含普通工具调用的 assistant turns，不是 token 预算。
- Stuck 使用 16，避免小说理解、Memory 读取和多步核验被过早截断；替换当前统一的第八轮 terminal preparation。
- 产品规定的正文统计、额外正文读取和批注读取次数仍由 Stuck 工具策略与 prompt 限制，不通过降低总工具轮数间接实现。
- 一旦模型返回纯文字且没有工具调用，说明它已经形成结果，下一轮直接进入 terminal-only，而不是继续暴露所有普通工具。
- terminal-only 仍最多尝试三次。

## 设计四：Prompt 和 Memory 职责分离

删除 Runtime 全局提示：

> Every assistant turn must call at least one available tool.

替换为更符合小说工作的规则：

- primary terminal 是唯一完成路径；
- Agent 可以调用普通工具补充信息、核验理解、追踪人物和叙事关系，或读取相关 Memory；
- 不需要为了满足协议而调用无关工具；
- 当已经形成可提交结果时，直接调用 primary terminal，不输出独立纯文字答案。

Memory 指令拆成两部分：

1. 通用 Memory 规则：权威顺序、文件组织、冲突处理、禁止保存临时过程等不变量。
2. Stuck Memory 使用规则：在结束前简短判断本轮是否自然产生了值得跨任务保留的信息；有则维护并提交，没有则直接 terminal。

Stuck 应继续提醒模型考虑 Memory，但不得要求为了判断空状态而调用 `list_memory_files`，也不得仅为了初始化 Memory 或刷新索引而延迟 primary result。

## 设计五：DeepSeek reasoning continuation

本轮保持现有 canonical reasoning block 表达，不新增其他 Provider 的 continuation 抽象。

需要强化以下不变量：

- 只保存完整成功 attempt 的 reasoning；
- 按收到的 delta 顺序原样拼接，不 trim、不摘要、不转成可见 text；
- 下一轮仅由 `DeepSeekChatAdapter` 写入 `reasoning_content`；
- aborted、timeout、SSE 解析失败或不完整 block 的 reasoning 全部丢弃；
- reasoning 不进入 Renderer DTO、Stuck activity、内容无关 progress 或 durable Audit；
- activity 中的 `reasoning` 仅是状态枚举，不包含 reasoning 数据。

## 错误分类

不要再把所有 transport failure 统一映射成 `provider-contract`：

| 失败 | Runtime 分类 |
| --- | --- |
| 等待响应开始超时 | deadline / response-start |
| chunk idle | deadline / stream-idle |
| 用户取消 | cancelled |
| 请求建立前网络失败 | provider-network |
| 非法 SSE、缺失完成标记、非法 block | provider-contract |
| 鉴权或 rate limit | 保留 Provider 原始规范化类别 |

Renderer 可以继续把两类 deadline 显示为统一的“模型响应超时”，但 Audit 和诊断必须能区分。

## 实施顺序

### 第一阶段：SSE transport

- 提取增量 SSE reader；
- 实现 response-start 与 chunk-idle timeout；
- 限制 retry 只发生在流开始前；
- 保持完整 attempt 原子提交。

### 第二阶段：Runtime turn

- 加入 `TaskProfile.turns`；
- 将 Stuck 普通工具轮上限设为 16；
- prose-only 立即进入 terminal-only；
- 保留三次 terminal repair；
- 删除全局“每轮必须调用工具”提示。

### 第三阶段：Memory 与 activity

- 拆分 Memory 通用规则和 Stuck 使用规则；
- 接入 waiting/reasoning/responding activity；
- 使用 progress heartbeat 修正 quiet 判断。

### 第四阶段：验证和文档同步

- 完成自动化、内容无关真实 API 探针和隐私检查；
- 通过后再更新 `architecture.md`、`agent-runtime.md` 和 `status.md`；
- 不提交、不合并、不推送，等待人工审查。

## 测试矩阵

### Provider

- 响应总时长超过 60 秒，但每个 chunk 间隔小于 idle timeout：成功；
- 无响应头、无首 chunk、中途 idle：分别得到正确分类；
- 流开始前可重试，流开始后不重试；
- incomplete SSE 不产生 canonical assistant message；
- partial reasoning 不进入下一请求；
- 完整 reasoning 在第二轮原样续传；
- specific fallback 只暴露 primary terminal；
- `deepseek-chat` required 行为不变。

### Runtime

- 普通工具可连续运行超过八轮；
- 第十六个普通工具 turn 后进入 terminal-only；
- 任意轮 prose-only 后立即进入 terminal-only；
- terminal-only 最多三次；
- terminal 仍必须单独调用；
- usage 正确聚合所有完整和失败 attempt。

### Activity 与隐私

- waiting、reasoning、responding 映射为正确的 Hobbes 文案；
- 持续 progress 时不显示“打瞌睡”；
- 真正 idle 时仍显示“打瞌睡”并最终超时；
- progress、Renderer、Audit 不包含正文、reasoning、工具参数或 Provider body；
- tool activity 继续优先显示具体动作。

### Production-shaped 真实探针

只记录：

- Provider request 序号；
- 响应头、首/末 chunk 和完成时间；
- chunk/frame 数；
- finish reason；
- reasoning/text/tool call 的布尔值和数量；
- 允许白名单内的工具名；
- usage 和规范化状态。

## 验收条件

1. 持续输出超过 60 秒的 DeepSeek reasoning 不再被误判为 timeout。
2. UI 能区分等待、冥思苦想、整理思路和具体工具动作。
3. production-shaped Stuck 可以调用普通工具补充小说理解，并最终稳定进入 terminal。
4. Memory 会被提醒考虑，但不会仅为查空或初始化而阻塞主要结果。
5. 失败 attempt 的 partial reasoning/tool call 不进入 continuation 或执行。
6. 不恢复简单延长 deadline、60 秒自动重试或共享总预算补丁。
7. 不引入其他 reasoning Provider 的类型或适配层。
