# GPT-6 Ultra：订阅线路兼容说明

2026-09-13；DSH `0.1.5-alpha.1`，V1ki `dsh-plugin-subscriptions@0.9.0`，
模型仍为 `codex/gpt-6-astra`。

## 原因与真实复现

订阅插件从实时目录读到了 `ultra`，并把它直接作为
`reasoning.effort: "ultra"` 发送到 Responses 后端。目录描述其实是
“Maximum reasoning with automatic task delegation”：这是组合的 harness 模式，
不能直接等同于 wire reasoning effort。

在当前原生 DSH 8889 中新建了一个独立空工作目录会话，只要求回复固定文本，
未修改已有会话、加载插件、发送机器人动作或调用工具。真实请求在约 2.1 秒后返回
HTTP 400，错误字段是 `reasoning.effort`：不接受 `ultra`，接受值最高为 `max`。

- 诊断会话：`df711766-03f9-4ee2-816d-65c0d8945e9e`
- 请求：`318c0a8d-bb7e-4732-a85b-ef2972fe85c6`
- 用户提示：1；assistant 消息：0；tool calls：0；机器人动作：0。
- 原始记录保留在 `run.rkfap8` 的独立 canary Session 中，没有覆盖机器人任务记录。

## 薄兼容方式

新增可拔插的普通 Cordis 插件 `@clawspine/dsh-runtime/codex-ultra`。
它只使用 DSH 已公开的 `agent/request` 和动态 context 接口：

1. 用户在原生 UI 选择 Ultra，`model/selection` 保留这个选择。
2. 在 DSH 的 `prepareCall` / 请求记录之前，把 Codex Ultra 转为 wire `max`。
   实际 `request/header` 和 provider 收到的参数均是 `max`，没有伪造请求记录。
3. 原生 context / trajectory 明示映射，并提示模型在有价值时自主使用现有
   DSH subagent 工具进行并行委派。不增加 HR、强制子 agent 或新聊天循环。
4. 用户切换到 High、Max 等其他档位时原样执行；其他 provider 不受影响。
   Max 本身若不受所选模型支持，仍由 DSH 原生 capability 检查报错，绝不降到 High。

这是 **DSH 中的 Max + 主动委派指导**，不声称复刻 Codex 内部 Ultra 调度器，
也不保证每条提示都会实际产生子 agent。模型、权限、人类停止入口均不变。

新启动的仿真 profile 会自动装载它；登录专用 profile 不额外依赖机器人 runtime。
未给正在运行的用户 DSH 热装插件，也未重启当前服务。代码更新后按普通启动流程
重新启动才会使用新版本。

## 验证边界

真实原生 DSH loop 的离线回归验证了：UI selection Ultra 保留、request/header
记录 Max、wire 为 Max、delegation context 可见、手动切换 High 生效。
模型响应由确定性测试 adapter 提供，不冒充真实模型成功。

真实网络验证目前只包含上述 **修复前 Ultra 400 的复现**；现有机器人会话本身
已有 Max 成功响应记录。为了不启动第二个 OAuth store writer 或修改用户正在运行
的 host，本次没有在热运行 host 上测试修复后的 Ultra，也没有做机器人任务试验。

测试命令：

```bash
corepack pnpm@11.7.0 --filter @clawspine/dsh-runtime exec vitest run test/codex-ultra.test.ts
node --test scripts/ai/subscription-provider.test.mjs scripts/ai/subscription-canary.test.mjs test/rsi-launcher.test.mjs
```

官方资料：[GPT-6 Astra API 模型参数](https://developers.openai.com/api/docs/models/gpt-6-astra)、
[Codex 模型与 Ultra 说明](https://learn.chatgpt.com/docs/models)、
[原生子 agent 说明](https://learn.chatgpt.com/docs/agent-configuration/subagents)。
OpenAI Docs 用于区分模型 wire effort 与 harness 自动委派模式；实际账号线路能力
以本次真实 HTTP 响应为证，不能仅凭目录或产品名称推断。
