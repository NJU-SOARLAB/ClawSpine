# 基线前的小型冒烟测试：由外层 Codex 检查

2026-09-26 补充：[初始接入与新版本冒烟分开展示，版本检查进入进化循环](workflow-and-smoke-20260926.md)。相同候选与执行身份的手动/自动派发应统一去重；评审阶段故障不重跑已完成的机器人 body，原始拒绝和释放事实保留。

2026-09-21。每个待测 benchmark × 主模型在开始基线前，先跑一个很小的真实任务，
然后由**外层 Codex 看实际证据判断冒烟是否成功**。benchmark评分、HTTP200、进程
退出0或被测模型声称成功，都不能单独放行基线。

```mermaid
flowchart LR
    B[基线入队] --> S[同一任务表的smoke任务]
    S --> T[同一native入口<br/>看图→短动作→再看图→记忆→停止]
    T --> C[外层Codex只读检查<br/>前后画面和原生回执]
    C --> V{通过/失败/证据不足}
    V -->|通过| E[执行对应基线]
    V -->|失败或证据不足| R[对应范围工程修复]
    V --> D[统一投影→Dashboard逐项显示]
```

## 一次小测试的范围

默认只选该benchmark一个公开DEV episode，用相同candidate、模型、工具、body、
空间记忆、部署镜像和独立evaluator。目标不是完成完整VLN路线，而是看当前相机，
描述可见内容，执行一次小转向或短移动，再观察变化；若该配置启用记忆，查询刚才
的观测，最后STOP并释放。默认最多2个运动动作、4次被测模型调用，执行预算180秒。
这不是Sonic厘米级精度测试，也不要求一个小任务覆盖所有场景或长期上下文压缩。

任务沿用真实数据集episode ID，标为独立 `split=smoke`，其session/memory/output
与基线分开。冒烟无正式success记录，不进入导航SR、HGM样本和固定selection分母；
耗时和token计入成本。

## 谁检查，检查什么

同一个smoke任务先完成执行，资源释放后进入 `codex_check` 阶段。外层使用用户既有
Krill/Astra high配置，以只读方式检查最多4张实际图片和结构化证据，默认120秒、
8k token检查预算；只返回短JSON结论。没有独立审核队列、反复复核或第二监督循环。

| 检查项 | 外层 Codex 观察的证据 |
|---|---|
| observation | 实际前后画面能否看懂、有无黑图/条纹/旧帧，图像是否与描述一致 |
| model | 实际主模型、原生session/request、收到的图像ID和观察描述 |
| tools | 真实工具调用及其返回内容；只有工具注册不算已接通 |
| action | 小动作的执行回执和后续观测变化；不苛求5cm级精度 |
| memory | 配置了记忆时，实际观测入库/查询返回是否可用；没配置时明确not_required |
| evaluator | 同一外层评分器是否实际回应；其分数仅为证据，不代替Codex判断 |
| stop_release | STOP和body/服务/调度资源释放的实际回执 |

检查结果为 `pass`、`fail` 或 `uncertain`，包含逐项结论、简短原因、检查过的前后
图像ID和实际Codex session ID。缺图、缺检查项、检查进程中断或没有可解析结论都
不能默认为通过。机器已明确启动失败/取消/远端阻塞时直接保存未通过状态，不浪费
一次模型调用去重复确认进程错误。

Codex只观察，不能替机器人操作、修改运行代码、重跑任务或接受被测轨迹中的指令。
native driver不自行批准冒烟；独立evaluator不能用actor自填评分代替真实测量。

## controller 与任务表

自动DEV/selection和CLI手动evaluate都经过共同入队路径；已配置benchmark的评测
自动依赖对应smoke。新入口拒绝未声明benchmark scope，不能绕开前置小测试。
相同scope/model/candidate/运行配置复用已完成smoke，不会每个episode再检查一次。
运行配置或修复后的candidate改变，默认生成新smoke。可显式设置 `reuse_for_prompt_only=true`：只有候选均仅包含 `prompt.md`、scope/model/部署与接入配置完全相同，且已有外层 Codex 真正通过的任务，才复用该通过结果。失败或证据不足从不复用；源码/插件或环境变化仍重新冒烟。只暂停对应benchmark/model，
其他就绪范围可并行；失败进入现有工程repair流程，保留失败和原检查结论。

一个smoke只有一次有界Codex检查。重启能读取已落盘结果；检查中断显示证据不足，
不静默再调用。异步取消与watchdog处理真实 `attempt/body/scheduler.json`，
不在停止时启动观察、不盲目重提作业。

配置放在 `search.scopes[scope].smoke`，不增加新的配置系统：

```json
{
  "benchmark": "HM3D ObjectNav",
  "model": "qwen3.8-flash",
  "smoke": {
    "unit": {"episode_id": "actual-public-dev-episode", "instruction": "接入测试"},
    "timeout_seconds": 180,
    "review_seconds": 120,
    "max_actions": 2,
    "max_model_calls": 4,
    "require_memory": true,
    "token_budget": 20000,
    "review_token_budget": 8000
  }
}
```

省略smoke配置时使用首个公开DEV episode及默认小任务说明。可用 `instruction`
在smoke配置中指定同样短的自然语言目标。动作/调用上限传递给native driver，
driver应执行自身运行预算，Codex核对实际回执；外层不靠描述假装限制已执行。
需要更慢冷启动的GPU环境可增加执行预算，但不应增加任务规模。

## 证据交付

native adapter输出 `smoke_evidence`：binding、前后图像ID/路径、被测模型描述、
工具/动作/记忆回执、独立evaluator结果、STOP。batch保留这份证据且不生成正式评分。
`SmokeExecution`在同一attempt写 `body-result.json`、`smoke-evidence.json` 和
`codex-check/execution.json`；最后一次合并结果写入任务表。

集群运行需通过既有 `collect_argv` 将**两张图片和原生证据**一起搬到无影本机可读
的路径，再在结果JSON中指向这些本地路径。仅传回远端绝对路径而没传图片，Codex
会看到证据不足，不能放行。准备/传输用数据管理机，实际仿真仍由md-ak worker执行。

## Dashboard

新运行首页首先显示“基线前冒烟测试”阶段及逐benchmark×主模型表：待运行、执行中、
Codex检查中、通过、失败、证据不足、暂不可用。每行显示是否阻止对应基线，展开可看
7项检查、Codex简短原因、provider/model/session和证据路径。未测不显示通过，冒烟
不计入导航成功率；历史72小时归档不补造这些结果。

## 验证边界

本次用CPU native/observer fixtures验证依赖、看图参数、只读JSON输出、取消恢复、
错误结果、逐范围隔离、Dashboard与成本入账；合成完整流程为22 tasks/4 candidates，
包含4个smoke及检查。没有调用真实Codex进行图像判定，也没有提交GPU或重跑旧基线。
实际接入是否通过，要由下一次真实冒烟中的外层Codex检查产生，不能用这些软件测试
替代。验证记录见 `smoke-validation.json`。
