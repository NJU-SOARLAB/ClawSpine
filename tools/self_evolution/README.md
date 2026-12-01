# 当前启动入口（2026-09-29）

主仓库运行 `./scripts/evolution start --fresh` 创建并启动干净的新运行；
`./scripts/evolution start` 继续当前运行；`./scripts/evolution doctor` 只读检查。
运行路径集中在 `~/.config/clawspine/system.toml`，模型配置由它引用统一 AI TOML。
当前实现已由原生 Codex Controller 决策，Python 负责持久化和执行。
启动范围、隔离、共享依赖和实测限制见
[统一入口](../../docs/self-evolution/system-entry-20260929.md)。
新 md_ai_kit attempt 由固定版本的独立本地进程执行。外层发布只等待本地任务及旧版执行器收尾，
新 Controller 接管同一云作业记录，排队与运行中的 GPU 作业不阻挡发布；停止与截止仍独立生效。
实现、兼容边界及无 GPU 的进程实测见[发布接管](../../docs/self-evolution/publication-handoff-20260929.md)。
以下带日期的段落保留历史设计时点，不能作为当前部署路径来源。

# Codex controller 架构方向（2026-09-25）

用户明确由持续Codex CLI会话负责实验决策、DSH改进和编排自修复；Python保留执行、
任务持久化与事实投影。设计、权限、自动发布、HGM工具化及迁移验收见
[架构方案](../../docs/self-evolution/codex-controller-architecture-20260925.md)。
**当前代码的Controller仍是Python决策实现**，尚未切换为上述模式。

长期记忆与近期部署见[2026-09-25 自进化方案](../../docs/dev_plan/self_evolution_2026_09_25.md)：
优先验证Hindsight，保留现有SQLite与单套记忆服务；远期扩展不作为当前前置条件。

# 2026-09-24：研究与代码模块进化

当前入口仍是一个controller、一张任务表、worker和事实投影。新一轮配置可使用
`limits.resource_classes={"codex":1,"gpu":2,"local":2}` 分离容量；未设置消费上限。
排程预估与故障timeout分开，提案需要能完成DEV/selection链路，截止末段排空队列。

候选支持 `prompt.md` + `candidate.json` + `modules/*.mjs` + tests。参考
[可运行模块种子](examples/module-seed/candidate.json)；论文检索、机制/反证、源码、
本地测试和原生加载证据分别记录。网络来源以论文/作者仓库/官方接口为先；不搜题目答案。
实际工具调用仍由DSH完成。模型工具未结束与provider失败不再混成同一种有效失败。

`search.scopes[scope].repetitions` 在新run初始化时显式展开独立计量ID，保留
source_episode_id；不要把它当新的任务家族。`batch_size` 选择同候选小批，
每题独立session/memory，批次复用已准备的只读依赖；同一仿真进程跨题reset仍须
单独的真实验收，不把CPU接口测试当作Habitat/G1已通过。

`context_policy` 可在candidate.json或executor.batch.config声明
`{"threshold_ratio":0.23,"retain_ratio":0.08,"summary_tokens":4096}`，使用
原生DSH compaction-basic和同一主模型。这是上下文容量策略，不是Token消费预算。

工程修复需scope.runtime_source及repair.enabled，产出新的runtime_deployment，
才可排新的任务；旧失败/已计分结果不变。无部署目标不复制prompt冒充API修复。
CPU研究进程通过bwrap遮住运行目录，只提供公开DEV证据；缺少bwrap直接报工程错误。

全部修复和验证边界见
[实施记录](../../docs/self-evolution/infra-module-evolution-20260924.md)。
以下保留历史设计说明；预算相关旧段落以AGENTS中的用户修正和本节为准。

---

# 2026-09-23 当前运行约定

不设置自动费用、token、累计GPU小时或实验时长预算。`limits`只保留并发数量；
缺失累计卡时上限表示不限制，不能解释为0。usage仍按真实回执记账。单次网络/
进程超时、人工停止、取消和资源释放继续有效；冻结测评的终止条件与费用无关。
旧记录中的上限属于历史条件，不复制到新工作。

现有目录可执行 `disable-budgets --reason ...` 保存旧配置后移除未来限制；
这不会把finished实验改为ready，也不会重跑历史任务。初始化可省略deadline。

`conversation send --id ID --text TEXT` 把消息放到同一tasks表；
`run --conversation-only` 只消费conversation和明确的integrity任务，已结束测评
保持关闭。后续消息用同一真实Codex session续接；忙时排队，不伪称实时插入。
`conversation cancel` 只停止当前回复。Dashboard的消息和检测按钮通过该入口
提交；页面GET不调用模型。ModelTrace/AIG由integrity任务单次执行，不另起监督器。

下面保留原接口与设计说明；涉及默认预算和只读对话的旧描述以上述约定为准。

---

# Self-evolution v2

一个 controller、一张可调度任务表、一个可复用 worker、一套事实投影。
这是外层实验系统；机器人运行时仍是 native DSH + ClawSpine。

```mermaid
flowchart LR
    U[用户任务 / 配置] --> Q[SQLite tasks]
    C[controller] <--> Q
    Q --> W[Execution / md-ak worker]
    W --> N[同一 NativeAdapter<br/>prepare或serve → 多episode → close]
    N --> F[attempts / evaluations / usage事实]
    F --> H[HGM choose纯函数]
    H --> Q
    F --> P[唯一project.py]
    P --> D[Dashboard / Markdown / Feishu]
```

## 已实现

基线前自动安排一个小任务并由外层 Codex 看图检查，检查通过才放行对应
benchmark/model；任务表和Dashboard显示每项状态。详见
[冒烟流程](../../docs/self-evolution/benchmark-smoke.md)。这不是benchmark评分审核循环。

- `store.py`：只有 `tasks` 调度工作；`attempts/candidates/evaluations/usage/events`
  是同一 SQLite 的事实表，不能各自派单。领取、结束、去重、预算都用短事务。
- `controller.py`：失败按同任务的有界 attempt 续跑；外部依赖只阻塞依赖任务；
  首错驱动一个有界工程修复任务，不再创建 review-of-review。
- `worker.py`：显式 argv、私有 episode/session/memory/socket、有限日志、首错、
  截止、进程组释放。父进程硬死也关闭其子执行器，避免重启后重叠运行。
- `native_adapter.py`：同一入口服务 smoke/DEV/selection/holdout；自然语言目标
  发给 native driver，独立 evaluator 出分。可持有一次启动的服务跨 episode 复用。
- `scheduler.py`：无影上 md-ak 2.3.0 提交/查询/收集/停止，job ID 落盘后才继续；
  数据管理机仅用于显式发布/采集文件。未知提交副作用不盲目重投。
- `search.py`：HGM 启发的 own/clade Beta Thompson sampling；评测和扩展分离，
  保留低分但可能有价值的家族，不增加模型角色。详见 [机制映射](../../docs/self-evolution/hgm-design.md)。
- `project.py`：已声明的固定分母、有效二项结果、无效尝试、未跑、用量、资源和
  必须外部介入的警告。只有完整固定 selection 配对才产生比较差值；不自动晋级。
- Dashboard v2 只读 `reports/evolution.json`；旧72h默认读取历史快照，
  不再启动付费完整性巡检/oversight。`report.py` 将同一投影发到飞书，无模型。

## 使用

所有命令从主仓库根目录执行，Python 3.10+。核心无第三方Python依赖。

```sh
python3 -m tools.self_evolution --root /path/to/new-run init --config run-config.json
python3 -m tools.self_evolution --root /path/to/new-run candidate \
  --id B0-qwen --artifact /path/to/seed-source --scope hm3d-v1/qwen3.8-flash
python3 -m tools.self_evolution --root /path/to/new-run enqueue \
  --kind smoke --spec smoke-job.json --key first-native-smoke
python3 -m tools.self_evolution --root /path/to/new-run run
python3 -m tools.self_evolution --root /path/to/new-run status
python3 -m tools.self_evolution --root /path/to/new-run stop --reason operator
```

`init` 只建新目录和空任务表，不提交任务；`run` 才消费队列。已有目录不能被 init
覆盖。无需“批准一份回执”才能推进。任务在 `ready → running → done` 运行；
可恢复故障回 `ready`，明确外部依赖为 `waiting_external`，耗尽尝试为 `unavailable`。
模型失败是一个完整评测结果，成功值为 false，任务仍可 done。

当前版本 `run` 支持 `SIGUSR1` 请求重读 `evolution.json`，在下一 tick 校验并
只影响未来新建任务，已排队和运行中的 JobSpec 不变。重读不能扩大预算、改变
截止时间、运行身份、模型或固定任务集合；拒绝会保留旧配置并记录事件。
必须确认 controller 是包含此信号处理器的新版本进程；旧进程收到 `SIGUSR1`
可能直接退出，不能用修改磁盘源码来假定旧进程已支持热重读。

用户明确追加运行时间后，先停止 controller 并确认运行中的 attempt 已结束，再用
`extend --deadline <带时区的新截止时间> --reason <授权依据>` 继续同一 run。
可显式设置累计上限 `--max-gpu-hours`、`--max-tokens` 和并发 `--max-workers`；
命令保留旧配置快照和授权事件，不改变 GPU 并发上限或已排队/历史任务。
`--disable-search` 关闭自主候选提案规划；固定 selection 仍按现有策略调度。
取消和耗尽的任务不会自动复活，需要为缺失评测明确排入新任务。
只改变全局截止时间不会使已通过的同运行时 prompt-only 冒烟失效。

候选 seed 登记时复制到 run/candidates，改进在 attempt/source 私有副本中实施。
父版本和已运行数据保留；修复/提案只能登记自己的完整源码副本。传 artifact 应为
**实际可部署的候选源码目录**，不是包含所有日志/依赖的整个72小时运行目录。

有界配置示例（需填写你自己的未来截止时间和实际 driver）：

```json
{
  "id": "navigation-v2",
  "deadline": "2026-10-01T12:00:00+08:00",
  "limits": {"max_workers": 2, "max_gpus": 2, "max_gpu_hours": 4, "max_tokens": 2000000},
  "repair": {"enabled": true, "max_per_scope": 2, "seconds": 600, "token_budget": 150000},
  "search": {
    "enabled": true, "seed": 1, "policy": {"alpha": 0.5, "max_candidates": 4},
    "scopes": {
      "hm3d-v1/qwen3.8-flash": {
        "model": "qwen3.8-flash", "batch_size": 4, "max_expansions": 3,
        "episodes": [{"episode_id": "dev-001", "instruction": "走到厨房的桌子旁。"}],
        "executor": {"argv": ["/path/to/python", "-m", "tools.self_evolution.worker", "batch", "{attempt_dir}/batch.json", "--workdir", "{attempt_dir}/batch"], "timeout_seconds": 600, "gpus": 1, "token_budget": 100000},
        "selection": {"baseline_id": "B0-qwen", "after_dev": 1, "episodes": [{"episode_id": "selection-001", "instruction": "沿走廊走到门边。"}]}
      }
    }
  }
}
```

示例任务只是接口示意，不是已验证的场景任务。Qwen/DeepSeek 使用两个 scope，
分别填真实冻结任务、相同条件和实际模型ID；共享方法源码也不共享统计分母。
driver配置放在 `executor.batch` 中，例如：

```json
{
  "adapter": "tools.self_evolution.native_adapter:factory",
  "config": {
    "serve_argv": ["/path/to/python", "/path/to/body-service.py", "--ready-file", "{ready_file}"],
    "run_argv": ["/path/to/node", "/path/to/native-dsh-driver.mjs", "--unit", "{unit_file}"],
    "evaluate_argv": ["/path/to/python", "/path/to/outer-evaluator.py", "--unit", "{unit_file}", "--receipt", "{native_result_file}"],
    "timeout_seconds": 120, "serve_timeout_seconds": 600
  }
}
```

这些文件名是需配置的接口，不是假装已存在的现场driver。controller自动加入candidate/model/split/tasks，worker加入workdir/deadline；不在字符串里生成新Python程序。

## 单一 native worker 合同

`Execution` 的 JobSpec 至少有 `argv,timeout_seconds`；评测还要有 `model,split,units`。
环境凭据用 `env_from: {child_variable: existing_variable}`，不把key写进JSON。
命令从 `SELF_EVOLUTION_RESULT_FILE` 得到结果路径，返回：

```json
{
  "outcome": "completed",
  "evaluations": [{"episode_id":"dev-001","model":"qwen3.8-flash","split":"dev","valid":true,"success":false,"metrics":{"spl":0}}],
  "usage": [{"provider":"bailian_token_plan","model":"qwen3.8-flash","input_tokens":100,"output_tokens":20,"cached_input_tokens":0,"cost_cny":null}],
  "release": {"body_released":true}
}
```

退出0但没有这个结果是基础设施错误；HTTP200不供应导航分数。
错误 outcome 为 `infra_error` / `external_blocked` / `task_failure`，附
`failure:{code,message,retryable}`。成功值false是真实失败；无效观测为
`valid:false,success:null`。完整的前序episode落盘后保留，后序失败不抹掉它们。

batch 参数：`adapter:"tools.self_evolution.native_adapter:factory"`，`tasks` 是
episode清单；`config` 包含 `candidate_id,artifact,model,split,run_argv,evaluate_argv`。
可选择 `serve_argv` 启动长期服务并写 `ready_file` 的 `{endpoint:...}`，或
`prepare_argv/close_argv` 连接/准备已有服务。`run_argv` 是**实际native DSH driver**，
接收 `{unit_file}`，回传同一 `binding`；`evaluate_argv` 是外层测量命令，
读取 `{native_result_file}` 返回唯一对应评分行。actor自行填写的evaluations不采用。
传输层只给episode ID、自然语言instruction、source/model/split与本实例路径；
private predicates/reference routes不会混入公开goal文件。

服务与每个命令仍用同一个 Execution，不起新监督线程。batch设置
`cleanup_grace_seconds:10` 给close留时间；socket使用短 `/tmp/cse-*`，状态写本次
attempt。一次准备、多次独立session/memory，比每题重新提交、加载、销毁更省启动成本。
实际GPU warmup收益必须在目标环境测量，不从CPU测试推断。

## 集群：提交一次，允许接管

基础文件修复使用版本化目录；`foundation.py` 复用已有 archive 与外部资产引用，
只替换明确指定的主库文件，并记录源码清单和前后哈希。先停止修改被打包的文件，
再执行以下命令；发布之后用新配置提交新 attempt，不修改旧作业的 foundation。

```sh
python3 -m tools.self_evolution.foundation build \
  --base /path/to/run/foundation-r4 --repo /path/to/ClawSpine \
  --output /path/to/run/foundation-r5 --purpose 'Describe this runtime repair' \
  --replace tools/self_evolution/habitat_adapter.py
python3 -m tools.self_evolution.foundation publish \
  --foundation /path/to/run/foundation-r5 \
  --remote-dir /data/nas_ray/path/to/run/foundation-r5 --host dev_H100
```

`--replace` 可重复；bootstrap 源码被替换时同步更新外部 `bootstrap.py`。
build 校验 base 清单且拒绝已有输出；publish 校验远端文件并允许同内容重试，
不复制大型依赖、不读取凭据内容、不提交 GPU，也不表示 runtime 或导航已通过。

设置 `kind:"mdak"`，`mdak_cli` 为无影本地2.3.0绝对路径，`gpus` 必须等于
`job.num_gpus`。`job` 为 `cluster,image,cwd,num_gpus,argv,os_env_vars`；JSON作为
合法YAML输出一次。用标准集群名，cwd指目标共享NAS。只有 `*_FILE/*_PATH`
凭据引用可以进入job环境，不写密钥值。

可配置 `publish_argv`（在占GPU前上传 `{workdir}/batch.json` 和必要源码）、
`collect_argv`（将本job结果搬至 `{result_file}`）；argv支持
`{workdir},{job_file},{job_id}`。`result_path` 适用于本机可见的NAS镜像。
结果路径必须每attempt独立，例如包含 `{attempt_id}`。本机/远端挂载路径不同，用 `deployed_artifact` 指明已发布候选在NAS上的路径，`publish_argv` 用 `{artifact}` 上传本地源；worker的binding记录实际远端路径。源码、Node/Python依赖和
数据先放目标NAS，禁止每个episode重新pip/pnpm安装。

submit前持久化意图，返回ID立刻落盘；重启attach同job。submit响应丢失时标
`AMBIGUOUS_SUBMISSION`，按run_id查到实际job后用 `reconciled_job_id` 接管。
调度terminal之后仍须取结构化结果；stop响应不等于释放，继续detail确认。
无法确认时保留GPU预留和首页明确动作，不把它算作0占用。

`reconcile --task ID --result result.json` 仅接收同job的真实终态释放结果；
普通外部依赖恢复用 `resume ID`。这些是恢复命令，不是审批链。
独立 `watchdog` 命令只执行截止停止，不再运行整个主调度器。

## 成本、模型和日志

- Codex以工作项新session执行，`--profile krill`；工程/模块/提案 Astra high，
  数据解释 Terra high，文字协调 Sol medium；科学任务可显式xhigh。使用60k压缩、
  3k工具输出；不继承72小时整段HANDOFF，也没有默认付费巡检。
- 等待、费用运算、对照判断、投影、飞书均是脚本。没有事实变化的tick不写事件或快照。
- 每任务GPU/token预算在领取前保守预留；未知计量保留预留，不当成免费。
  已知usage结算后释放余额。Codex在usage事件边界到上限后停止，可能超出最后一条请求；
  这是调用边界软限，不是假装供应商提供硬token闸门。native模型以实际日志/worker限制为准。
- 首错、退出状态、耗时、16KiB默认stdout/stderr尾部和源目录保留；不保存整段内部推理。
  密钥值脱敏，完整敏感轨迹仍留各episode私有目录。
- `reports/evolution.json` 为唯一公开投影，`evolution.md`由其生成。飞书：
  `python3 -m tools.self_evolution --root RUN report --doc TOKEN`，默认4h，
  无变化不重发，`soarlab --as user`；不切bot。报告发布不控制实验续跑。

## 验证和边界

```sh
corepack pnpm@11.7.0 test:self-evolution
# 按改动补测；同一用例在组合分组中只运行一次。
corepack pnpm@11.7.0 test:self-evolution tree recovery
corepack pnpm@11.7.0 test:self-evolution test_scheduler
# 跨模块发布或明确需要完整回归时才运行：
corepack pnpm@11.7.0 test:self-evolution:full
python3 -m tools.self_evolution.demo --root /tmp/new-unique-v2-demo
RUN_ROOT=/path/to/new-run node tools/self-evolution-dashboard/src/server.mjs
```

默认运行当前关键流程的核心验收；详细失败变体按 control、tree、recovery、infra、
smoke、adapters、memory、views、conversation 补测，也可直接指定 `test_<模块>`。
`--list` 只列出选中的用例，`-v` 显示逐项结果。全部测试仍要求 Node 24，
不访问真实模型、GPU 或运行中的实验。完整回归自动发现新增用例，默认入口不随测试数增长。
旧分 benchmark 搜索、旧阶段切换和过时配置迁移的兼容用例已删除，
没有挪进另一个历史目录。[清理范围与实测](../../docs/self-evolution/backend-tests-20260930.md)。

demo只用显式合成actor，走真实controller/SQLite/worker/HGM/固定selection/投影，
不会调用Codex或导航模型。它证明执行流程，不能被导入为导航成绩。

本次验证覆盖真实本地子进程、CPU HTTP服务复用、fake md-ak CLI、重启/中断/取消，
以及Dashboard。**没有提交新GPU任务，没有证明HGM在VLN上涨分，也没有把旧A60
回执当新executor的实机验收。** 下一次运行需配置现场native driver、evaluator、NAS和
镜像，并先通过同一入口的小批真实smoke；不再用不同部署路径的组件测试替代它。

可选的逐 scope 资源与数据预检在原有外层 Codex smoke 之前执行，部署配置一致时跨候选复用。
配置、worker 回执、Dashboard 投影及 md-ak 延迟终态对账约定见
[resource-preflight.md](../../docs/self-evolution/resource-preflight.md)。
