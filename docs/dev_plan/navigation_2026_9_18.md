# ClawSpine + DSH 导航自进化开发计划

[当前实时计划](../self-evolution/live-plan.md) · [用户确认完整角色表](../self-evolution/model-routing.md)。本文件保留原设计和历史策略；最新用户角色策略覆盖历史medium默认，不回写冻结capture或trials。

日期：2026-09-18。实验周期：从正式启动 T0 起连续 72 小时。

本文是本轮实验的完整实施规格，覆盖研究目标、模型配置、空间记忆、官方任务与 G1 物理任务、开发隔离、并发部署、候选演进、评价、成本和进度汇报。文中“已核实”指本次规划阶段取得的证据；“实施”指尚待启动的开发与测评工作。能力探针、历史报告及作者试跑均不算本轮导航成绩。

## 1. 目标、交付与基本约定

目标是在固定资源内，由 Codex + GPT-6 提出可验证假设、设计实验并指导演进，以 DSH + ClawSpine 作为被演进的系统，通过其实际任务执行与反馈，提高导航能力，获得两个模型共用、效果与成本均有实测依据的导航提示词及模块组合。

### 1.1 必须完成的三条实验线

1. **官方任务线**：运行 GOAT-Bench、HM3D-OVON、R2R-CE、RxR-CE、HM3D ObjectNav 和 MP3D-EQA 的固定子集，使用各自任务协议和独立评价实现。
2. **机器人在环线**：在六个独立仿真场景中部署同一 Unitree G1 本体与 Sonic 底层控制器，完成语言路线、目标搜索、连续多目标与主动观察问答。
3. **快速回归线**：用五个 EB-Navigation 案例检查观察、行动、反馈、上下文组织和工具接口。此线不替代前两条主线。

官方 Habitat 的连续空间运动学层承担快速开发反馈；Isaac 中的 G1 + Sonic 物理层检验真实步态、执行误差、碰撞、恢复和停止。两层分别报告成绩。这里的六个场景是独立单 G1 实例，不是多机器人协作任务。

### 1.2 最终交付

- 一套跨 `qwen3.8-flash` 与 `deepseek-v4.1-flash` 共用的导航提示词及工具／模块说明。
- B0 初始版、H 最高分版，以及满足降本条件时的 E 效率版：完整源码、配置、依赖、提示词和加载证据。
- 可复现 benchmark、冻结的任务和场景 manifest、独立 evaluator、并发运行入口与复跑说明。
- 每模型、每 benchmark／任务族、每场景的初始与最终成绩；逐代变化、消融、失败分类、置信区间和成本。
- 真实 native DSH 输入、模型工具调用、观察、G1 移动、停止和外层判分的证据链。
- 模块档案及演进谱系，包含未晋级候选、保留／回退原因和下一步假设。
- 独立实验 workspace、精简证据目录，以及 SoarLab 中持续更新的进度与最终报告。
- 可长期复用、仅局域网开放的 self-Evolution dashboard：模型对比、指标涨幅、token／成本、任务与资源进度、候选谱系、典型任务快速视频和报告导出。

成功率提升是优化目标，不预先承诺涨分数值。若最终未改善，应交付完整负结果和原因，不能用开发演示代替固定 benchmark 成绩。

### 1.3 赛博神指导下的光荣进化

本实验用“**赛博神指导下的光荣进化**”描述三层关系：**Codex + GPT-6 是指导进化的外层“赛博神”；DSH + ClawSpine 套件是被进化的对象；DeepSeek V4.1 Flash 或 Qwen3.8 Flash 是该对象固有的“脑子”。** 外层依据证据选择改进方向，内层以自己的主模型感知、推理和行动，执行结果再回到外层形成下一代。

这里进化的是提示词、记忆组织、模块、工具编排与恢复机制，不训练或替换固有主脑的权重。这个比喻不赋予外层在计分中提供答案、接管导航或修改判据的权限；物理与评测证据仍决定是否真正进步。

| 角色 | 职责 |
| --- | --- |
| Codex + GPT-6：演进指导者 | 提出可验证研究假设，设计实验和候选，组织实现、审查执行产物、做消融、决定 keep／revert，汇总模块并发布下一代；同时承担环境、部署和报告 |
| DSH + ClawSpine：被演进系统 | 按外层冻结的候选执行任务，提供实际观察、行动、反馈及运行产物；开发运行可按明确任务生成局部提示／模块供外层审阅 |
| DeepSeek / Qwen：instance 主脑 | 一个 instance 选择其中一个模型完成任务内推理、感知理解、规划及全部语言生成，不负责提出本轮研究假设或决定演进方向 |
| ClawSpine / Core / body | 统一执行接口、控制权、取消、资源仲裁以及真实动作／停止／释放回执 |
| 外层 evaluator | 持有私有任务真值，评价轨迹与结果，不向 agent 提供答案或成功标签 |
| Dashboard / collector / reporter | 确定性采集、聚合、展示和同步证据；不承担机器人控制或候选自主选择 |

**图 1：赛博神指导下的光荣进化与职责边界**

```mermaid
flowchart TB
    C["Codex + GPT-6：假设、设计与采纳"] --> V["冻结共同提示词与模块候选"]
    V --> S["被进化对象：DSH + ClawSpine"]
    S --> Q["Qwen instance：qwen3.8-flash"]
    S --> D["DeepSeek instance：deepseek-v4.1-flash"]
    Q --> N["各 instance 自主感知、规划与执行"]
    D --> N
    N --> B["ClawSpine / Core / body：控制与回执"]
    B --> W["环境：官方模拟器或 G1 + Sonic"]
    W --> N
    N --> A["trial 结束：封存轨迹、产物与终态"]
    A --> E["独立 evaluator：私有判据与结果"]
    E --> C
```

研究假设与任务内规划是不同职责：DSH 仍需自主决定当前导航怎么走、何时检索和如何恢复；跨轮“应改哪个模块、为什么、怎样验证”的假设统一由 Codex + GPT-6 提出。Qwen／DeepSeek 的执行日志、临时提示、代码片段或模块可以成为素材，由 Codex 审查、提炼、纳入共同候选后再验证，不能自动自荐晋级。

Codex 不充当导航 Mission Agent，不在正式任务中代替被测模型操作机器人。人为移动、teleport、修复代码或改变物理条件会终止该记录版本；保留原记录，另开实验。

## 2. 已核实的基础与待解决工程项

### 2.1 代码和执行基础

- 当前 ClawSpine 是 TypeScript native DSH 插件实现。`playground/benchmark` 原有 Python runner 面向已退役协议，不能直接用来提交本轮任务。
- 原并发 runner 已有 native session、私有 worker、NAS 交付和轨迹收集基础，但仍固定于 Galileo 搬箱任务、单模型和固定判据；需要泛化任务、模型、候选和 evaluator。
- 已审阅主仓库基础 commit：`f5585c5dcef8bc2e1704f878b08b4adcd8a032d9`。当前工作区有大量未提交改动，Sonic 新接入亦包含未跟踪文件，实施不能只复制该 commit。
- 新的 unified Isaac 后端已经接入真实 Sonic encoder / decoder / planner ONNX，保留同一 G1 43-DoF 本体。历史证据支持真实控制推理与短段物理动作，尚不构成本轮导航 benchmark 基线。
- 现有导航主要是局部目标位姿伺服和遇障停止，缺少完整绕障、探索与进度管理。历史 Sonic 运行出现过停车 `pending-drain`，必须先验收并修复。

### 2.2 数据与部署位置

上海 `dev_H100` 的数据根为 `/data/nas_ray/dataset/foundation_data/`：

| 资产 | 已核实位置或状态 |
| --- | --- |
| Habitat runtime | `processed/navigation_runtime/habitat/baoding-scene_n1/v0.1.0-partial.4/` |
| 任务绑定报告 | `processed/navigation_runtime/bindings/baoding-scene_n1/v0.1.3/` |
| MP3D 几何 | `raw/restricted/navigation_scenes/baoding-scene_n1-20260810/habitat_scenes/`，90 个 GLB；已实际抽样读取 |
| HM3D 几何补全 | `raw/restricted/navigation_scenes/hm3d-geometry-v0.2-mt-hm3d-gapfill-20260825/` |
| HM3D semantics | `raw/restricted/navigation_scenes/hm3d-semantics-v0.2-20260824/`，含语义 GLB／标签、config、manifest 和完成标记 |
| GOAT 任务包 | `raw/opensource/goat_bench/gdrive-1N0UbpXK3v7oTphC4LoDqlNeMHbrwkbPe-20260806/goat-bench.zip` |

历史发布报告记录 900 HM3D + 90 MP3D 场景加载通过、181 个 HM3D 语义场景渲染通过。本轮只完成路径和部分文件核查，实施必须重新验证实际使用子集。

历史 bindings 引用的部分 R2R、R2R-VLNCE 和 HM3D-OVON annotation 路径当前不存在。先定位迁移位置或恢复原版本公开任务包，再校验 episode ID、scene ID、split 和文件 hash，不能因为旧报告写了 ready 就跳过检查。

北京 NAS 已有 Galileo、Lightwheel 以及 InternScenes 住宅／商业 USD。资源选址遵循“**先确定数据所在 NAS，再筛选能完成对应模拟器和传感器任务的 GPU，最后比较吞吐、排队和费用**”。官方 Habitat 任务优先在上海就地读取场景；G1 物理线优先在拥有对应 USD 的百度北京 NAS 上选择合适的 RTX 池。数据在 H100 所连接的 NAS，不代表 H100 自动适合该数据上的所有任务。

按照用户提供的训练平台 2.3.0 公告，**同一云服务商、同一地域的不同 GPU 池使用同一套 NAS**：例如 `baidu_bj_a800`、`baidu_bj_4090`、`baidu_bj_rtx6000` 可访问同站 NAS，因此从 4090 调整到 rtx6000 通常无需复制数据。此约定不跨云或跨地域：百度北京、火山北京、百度保定、阿里上海分别核验；不同位置的同名 `/data/nas_ray` 不是同一个文件系统。worker 启动时仍须验证实际挂载、权限和所选文件 hash。

每站分别记录数据 manifest、镜像和实际 GPU 型号；`dev_H100` 是开发机访问入口，不能代替实际调度节点的硬件证据。使用现有已取得的数据资产，新增需要接受条款的数据另行确认，不自动代用户接受新条款。

### 2.3 训练平台 2.3.0 与集群命名

本轮提交端固定使用用户指定的 **`md-ak==2.3.0`**；版本依据为本次提供的平台更新公告。服务端仍兼容旧集群别名，但新实验配置、资源账本和报告统一记录规范名称：

| 旧名称 | 规范名称 | NAS 归属 |
| --- | --- | --- |
| `aliyun_h100` | `aliyun_sh_h100` | 阿里云上海 |
| `huoshan` | `huoshan_bj_a800` | 火山北京 |
| `huoshan_4090` | `huoshan_bj_4090` | 火山北京，与同站 A800 共用 NAS |
| `baidu_a800` | `baidu_bj_a800` | 百度北京 |
| `baidu_4090` | `baidu_bj_4090` | 百度北京，与同站 A800 共用 NAS |
| `baidu_rtx6000` | `baidu_bj_rtx6000` | 百度北京，与同站 A800／4090 共用 NAS |
| `baidu_bd_a800` | `baidu_bd_a800` | 百度保定，名称不变；不是百度北京 NAS |

此次只读检查发现默认 PATH 中的 CLI 为 `md_ai_kit 0.3.2a39`，先前专用环境为 2.1.1，均不能充当本轮已升级到 2.3.0 的证据。实施时在独立实验工具环境安装，保留用户现有 CLI 和 Python 环境：

```bash
# EXPERIMENT_ROOT 必须指向本次独立 run 目录。
python3 -m venv "$EXPERIMENT_ROOT/tools/md-ak-2.3.0"
"$EXPERIMENT_ROOT/tools/md-ak-2.3.0/bin/python" -m pip install \
  md-ak==2.3.0 -i https://mirror.mondorobotics.com/root/public/+simple
"$EXPERIMENT_ROOT/tools/md-ak-2.3.0/bin/python" -m pip show md-ak
"$EXPERIMENT_ROOT/tools/md-ak-2.3.0/bin/md_ai_kit" --version
"$EXPERIMENT_ROOT/tools/md-ak-2.3.0/bin/md_ai_kit" --help
```

随后用这个绝对路径执行 `whoami`、`clusters`、当前作业查询和提交，防止脚本意外落回旧 PATH。提交端及会导入 SDK 的 materializer／driver／worker 固定相同版本，保存安装来源和依赖清单；job YAML、资源 selector、fileset 和 publish 参数以 2.3.0 实际 help／schema 验证，不沿用旧模板的枚举或猜测新命令。

规划时现有专用 CLI 的只读服务端目录已经列出规范名称；上海仅见 `aliyun_sh_h100`，未列出上海 RTX／PRO6000 池。这只是当时目录结果，T0 必须重新查询。`baidu_bj_rtx6000` 的名称不证明卡是 RTX PRO 6000 Blackwell、RTX 6000 Ada 或其他代际：当前资源计数接口未提供足够型号／显存信息，需要在实际分配的 worker 中核实。


## 3. 模型、embedding 与凭据配置

### 3.1 导航与空间记忆语言请求

| 项目 | 固定配置 |
| --- | --- |
| Qwen 路线 | `qwen3.8-flash` |
| DeepSeek 路线 | `deepseek-v4.1-flash` |
| 默认协议 | OpenAI-compatible |
| Token Plan Base URL | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` |
| 已给出的另一协议 | `https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic` |
| 凭据来源 | 私有环境变量／文件绑定 `BAILIAN_TOKEN_KEY`，不把值写入源码、manifest 或报告 |

当前账户的只读模型列表已确认两个准确 ID。实施初期验证 text、image、JSON、tool call、stream、usage 和取消行为，并记录请求模型与实际响应身份。

**一个 DSH instance 内使用统一主模型**：创建 instance 时选择 `qwen3.8-flash` 或 `deepseek-v4.1-flash`，绑定唯一的 `instance_model`／`languageModelRef`；其导航、对象／图像描述、关系解析、语言重排、记忆摘要、HR、子代理和动态工具中的全部生成请求均继承此绑定。Qwen instance 不混用 DeepSeek 生成记忆，DeepSeek instance 也不调用 Qwen4B 或 Qwen3.8 辅助推理。

不同 instance 可以选择这两个模型之一。调度器可以在一个 instance 结束后创建新的 instance 分配另一个模型，但禁止在已 admission 的 episode 中热切主模型；切换时使用新的 instance／session 身份并按协议清理任务记忆。每次请求记录配置模型、实际响应模型及角色，发现不一致时将该运行标为配置违规，不能静默转成另一模型条件。

Codex + GPT-6 的外层实验设计不属于 DSH instance 内的任务执行调用。固定 YOLOE 和独立云 embedding 是非语言生成感知／编码组件，不属于可混用的“第二主脑”。本轮仍保持两个主模型共用同一提示词、模块版本、传感器和工具契约。

移除记忆代码中的 Qwen4B 模型硬编码、SGLang 专用请求参数和缺失鉴权的本地服务假设。记忆检索结果直接返回 native DSH agent，不再套一个独立 Qwen4B Query Agent。纯检测器可保留 YOLOE；本轮不启动本地 Qwen4B 或本地 embedding 模型服务。

默认使用两个模型共同支持的确定性调用配置；温度、thinking 模式、最大输出和上下文预算在 canary 后一次冻结，正式比较中保持相同语义条件。若参数不能等价支持，记录协议差异，不能隐藏模型专用提示。Anthropic 路径只作为显式版本化配置，不在失败后自动切换协议、模型或账户。

### 3.2 云端 embedding：已验证的独立百炼服务

用户指定并固定的模型为 **`tongyi-embedding-vision-flash-2026-03-06`**，使用普通百炼 workspace，独立于 Token Plan。

- 用户提供的 workspace Base URL：`https://ws-ti1x6kpmds87lygs.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`。
- 此模型的**实际可用 API**：`https://ws-ti1x6kpmds87lygs.cn-beijing.maas.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding`。
- 同 workspace 的 `/compatible-mode/v1/embeddings` 已实测返回 `404 model_not_supported`；原生多模态 API 对文本与图片返回 HTTP 200，各产生 768 维向量。
- 使用原生请求结构 `input.contents`，初始固定 `dimension=768`。同一模型／维度／归一化约定用于文本查询、目标图和观察图的匹配。
- 这是用户选定的 Flash 服务。一次成功请求的延迟只作为能力探针，不表述为完成了最快模型排名或吞吐 benchmark。
- 普通百炼 embedding 的按量消耗单独核算，并纳入整体 token、请求次数、延迟和费用；不声称由 Token Plan Credits 抵扣。

GOAT 图像目标和 Astra 检索需要图文匹配，不能用纯文本 embedding 代替。移除旧维度硬编码并重建所有相关向量和索引；不同模型或不同维度的向量不可直接比较。

实施前使用公开开发样例检查文本、图像、图文检索、批处理、p50/p95 延迟、吞吐和失败率。两模型采用完全相同的 embedding 配置，并在 B0 前冻结。基线之后如需变更 embedding，必须作为新条件重新建立对照。

能力核查记录位于 `/home/user/develop/ClawSpineVLN72h/planning/` 中的 `embedding-capability-check.json` 和 `embedding-workspace-capability-check.json`。前者记录 Token Plan 路由未建立成功；后者记录本 workspace 的成功接口，均不含密钥。

**图 2：统一主模型的原生导航执行与独立 embedding**

```mermaid
sequenceDiagram
    participant U as 用户任务
    participant A as native DSH agent
    participant L as instance 唯一主模型
    participant M as 空间记忆
    participant E as 云端 embedding
    participant C as ClawSpine / Core
    participant W as 模拟器 / G1 + Sonic
    participant V as 外层 evaluator
    U->>A: 自然语言任务 admission
    A->>L: 当前观察、目标与任务状态
    L-->>A: 选择检索、观察或行动
    A->>M: 查询已有观察与证据
    M->>L: 必要的描述、摘要与语言处理
    M->>E: 文本 / 图像向量编码
    M-->>A: 位置、证据图与时效
    A->>C: 局部导航或停止工具调用
    C->>W: 执行实际动作
    W-->>C: 观察、运动与停止状态
    C-->>A: 工具结果，进入下一轮
    C-->>V: trial 结束后提交执行证据
    Note over A,M: 全部生成请求绑定同一主模型；不在 episode 内切换
    Note over V: 独立判分，不向 agent 返回答案
```

### 3.3 凭据与服务预算

embedding key 已保存于 `/home/user/develop/ClawSpineVLN72h/private/embedding-api-key`，目录权限 0700、文件权限 0600。运行时绑定到 `CLAWSPINE_EMBEDDING_API_KEY` 或等价私有文件配置。实验包只记录凭据引用，不复制值。

Token Plan 与普通 embedding 分别管理请求限额，并汇总成本。429 按 Retry-After 做有界退避，传输失败最多两次重试；等待和重试不延长 episode deadline。额度耗尽、持续限流或认证失败记录为服务故障，不自动购买套餐或切换到其他模型。机器人控制 RPC 超时后先查询已有 invocation 回执，避免重复执行动作。

## 4. 独立 workspace 与不可变交付

正式实验根目录：`/home/user/develop/ClawSpineVLN72h/<run-id>/`。

| 相对实验根目录 | 内容 |
| --- | --- |
| `capture/` | 初始 HEAD、必要 tracked diff、untracked 源码清单、完整 hash |
| `src/ClawSpine/` | 独立 clone，所有算法与实验实现工作在此进行 |
| `src/spatial_memory_evaluation/` | 从 BrainholeCenter 新源固定版本取得的依赖源码 |
| `releases/<generation>/` | 封存的源码、依赖、提示词、配置及 manifest |
| `workers/<worker-id>/` | 私有代码、DSH home、session、settings、依赖与可写 cache |
| `results/` | 每 trial 与每代结果，图片附件按 hash 去重 |
| `reports/` | 版本化报告快照、进度文本、数据表、待同步飞书内容与最终报告 |
| `dashboard/` | 可重建的本地索引、只读展示投影、demo 清单、schema／构建版本与局域网部署配置 |
| `private/` | 凭据引用、私有任务与评价资料；不暴露给导航 agent |

具体隔离要求：

1. 独立 clone 不用 `--shared`、alternates 或硬链接，也不创建依赖原仓库元数据的 linked worktree。原仓库可以继续开发和测试。
2. 从原 HEAD 加必要 dirty／untracked 源码捕获 Sonic、native launcher、platform 和 basic-skills 的实际依赖闭包，不复制全部缓存、旧 DSH 会话或凭据。
3. 捕获前后检查 HEAD 和选定文件 hash；并发修改导致不一致时重新捕获。封存后不再自动同步原仓库。
4. 部署器新增 `source.kind=sealed-snapshot`：保存 `baseCommit`、patch hash、untracked manifest、完整文件 manifest 和源码包 SHA256。worker 验证整个包；不自动 commit／push。
5. Node 24 与 `corepack pnpm@11.7.0` 固定；独立安装与构建，检查源码 symlink 的 realpath，不得回指原仓库或其他 worker 的可写目录。
6. 显式传入实验自己的 run directory、robot workspace、settings 和 DSH home；禁用隐式继承全局 provider 配置。各 worker 具有私有端口和进程组。
7. 依赖 store、shader cache、临时目录、Python bytecode、模型调用缓存、向量索引和输出隔离；资产与权重可只读共享。可共享经封存的依赖种子，但正式写入不共用。
8. 不改全局 HOME、不重启用户既有服务、不清理其他任务。只停止本实验的作业和进程。

此次计划文档与用户要求归档的论文写入当前 ClawSpine docs；正式开发、轮次 progress、核心修改和生成模块全部放到新 workspace。结束时交付补丁与合并说明，不自动覆盖原工作区。

## 5. 参考研究与空间记忆集成

### 5.1 权威源码与论文

- 源码：[BrainholeCenter/spatial_memory_evaluation](https://gitlab.mondorobotics.com/BrainholeCenter/spatial_memory_evaluation)。
- 规划阶段核实的 main：`964ea5080ed0201d3110f2d5641916c2d6ce3ff9`。
- 首版种子：`methods/gpt6-astra-high-3`，Evidence Atlas r54；原始选中源码 `6ad0020cee2618ed42de401762e5d069fb80e2d1`。
- 本地旧 checkout 位于 `0728-agentdesign`／旧 MondoMap 分支，不能作为最新 auto-design 的替代来源；保留原 remote 和工作内容。
- 已归档论文：[Spatial Memory by Agents, for Agents](../references/ICRA___Agentic_Spatial_Memory.pdf)。SHA256：`16f1cc418f6662e6560dfcc4b2108c490111f10944daf2411826bd34c682fe03`。

论文的空间记忆 QA、预建记忆导航和本轮在线 G1 + Sonic 导航是不同条件。论文 Table V 的导航结果使用固定控制器、已知碰撞地图与预建只读记忆，不能引用为本轮基线。其失败分析提示提前停止与当前视图复核不足，应作为首轮开发假设，而非预先保证的改进结论。

### 5.2 接入方式

通过独立 DSH memory plugin 和 Python sidecar 复用原生 memory package、工具执行器与数据结构，保留 `search_objects`、`search_views`、`inspect_evidence`、`search_timeline` 等能力。结果包含观察时间、位置来源、crop／context 图片和证据 ID，避免强行把不同记忆方法压成纯文本对象列表。

替换所有生成模型绑定为 trial 主模型，更新实际 builder／query／embedding 配置和使用回执。代码中需处理描述生成、关系解析、模型名字硬编码、SGLang 参数和云 API 鉴权，不能只替换一个环境变量。

首版采用已观察帧缓存、语言／向量缓存和观察前缀快照；批量处理新关键帧，在子目标边界确保快照更新。查询返回快照版本和 observation horizon。后续演进增量融合、对象去重、关键帧选择和更新策略。

不先用完整场景或未来轨迹建包再按时间过滤，因为构建时的融合和筛选也会泄漏未来信息。agent 看不到私有目标坐标、全场景语义地图或外层判分结果。

### 5.3 记忆生命周期与公平性

- GOAT 同一序列内跨子目标保留记忆，下一目标按协议逐次给出；新序列清空。
- OVON／ObjectNav／VLN 默认空记忆开始；预探索条件单独建 cohort 并计探索成本。
- 不同模型的语言增强结果不共享。缓存键包含实际模型、生成提示词、模块版本和观察内容／前缀身份。
- 正式 episode 的索引与生成缓存隔离；同 episode 内复用的收益如实计量，不让某候选免费继承另一候选的构建成本。
- 跨代保留通用代码、提示词和开发失败模式，不携带封存场景坐标、答案或评价反馈。
- 离线检索诊断可以复用同一合法观察前缀；闭环导航消融必须重新执行，不能重放旧成功轨迹作为新策略成绩。

## 6. Benchmark 清单、划分与预算

新增 native benchmark 根目录为实验副本中的 `ClawSpine/playground/benchmark/navigation/`。目录包含 README、公共任务 manifest、外层私有评价 manifest、adapter、evaluator、候选配置、运行入口和报告模板；大资产、密钥和原始输出不入 Git。

### 6.1 固定规模

以下数值是每个模型、每个版本的独立任务池规模。GOAT 一行以完整序列为单位；G1 的连续多目标案例亦以完整序列为一个运行单元。

| Benchmark / cohort | dev | selection | sealed holdout | 单运行单元墙钟上限 |
| --- | ---: | ---: | ---: | ---: |
| R2R-CE | 16 | 8 | 16 | 10 分钟 |
| RxR-CE | 8 | 4 | 8 | 10 分钟 |
| HM3D ObjectNav | 8 | 4 | 8 | 10 分钟 |
| HM3D-OVON | 16 | 8 | 16 | 10 分钟 |
| GOAT-Bench | 4 序列 | 2 序列 | 4 序列 | 30 分钟／完整序列 |
| MP3D-EQA | 8 | 4 | 8 | 10 分钟 |
| G1 + Sonic | 16 | 8 | 16 | 18 分钟／episode 或序列 |
| **主线合计** | **76** | **38** | **76** | — |
| EB-Navigation 回归 | 5 固定案例 | — | — | 2 分钟／案例 |

GOAT 的真实子目标分母在展开抽中序列后固定，保留全部原始子目标，不截成有利的长度，也不只统计已尝试子目标。每项官方指标还保留原始 primitive action 上限；上述墙钟是本实验额外算力限制，报告为固定预算的官方子集实验，不冒充全量榜单提交。

### 6.2 抽样与防污染

- 抽样使用固定种子 `20260918`，在看到被测结果前冻结 episode ID、scene ID、split、原始语言、目标模态和预算。
- 官方封存场景与 dev／selection 场景隔离，GOAT 与 OVON 共享 HM3D 时也执行跨 benchmark 的场景隔离，防止从另一任务线泄漏封存环境经验。
- OVON 保留 seen／synonym／unseen 类别分层及其官方含义；类别已见不等于场景已见。GOAT 覆盖类别、语言描述与图像目标。
- 官方任务保留原始语言及语义，不通过自行翻译或重写后仍宣称同一官方条件。G1 作者任务采用自然人类目标语句，语言和目标含义在基线前冻结。
- 只有通行可行性、源数据有效性等与被测成绩无关的检查可在 admission 前决定准入。基线后发现缺陷保留原分母，另给审定分析和新版本，不删除失败题。
- holdout 的逐例结果在候选冻结后才揭盲。执行中允许观察基础设施健康，不向调优会话暴露封存成绩或答案。

### 6.3 参考 benchmark 的使用边界

官方 Habitat 线使用各 benchmark 原始任务与评价协议。Uni-LaViRA 提供的 episode 包可辅助恢复缺失 annotation，必须核对是否经过作者筛选；不能将作者子集悄悄当作原始全量数据。

EB-Navigation 用于快速机制回归，不取代长程探索、持续记忆或物理步态证明。RxR 增强长指令覆盖，HM3D ObjectNav 提供传统目标导航对照，MP3D-EQA 增加主动观察回答能力。OpenUAV 和其他机器人展示不纳入 G1 结果；本轮不同时扩展无人机、四足或楼梯控制训练。

## 7. 六个 G1 场景与物理任务设计

| 场景 | 用途 | dev 数 | selection 数 | holdout 数 |
| --- | --- | ---: | ---: | ---: |
| Galileo | 实验室／工作区开发场景 | 4 | 2 | 0 |
| Lightwheel kitchen | 厨房开发场景 | 4 | 2 | 0 |
| InternScenes home-A | 多房间住宅开发场景 | 4 | 2 | 0 |
| InternScenes commercial-A | 商业空间开发场景 | 4 | 2 | 0 |
| InternScenes home-B | 不同住宅封存场景 | 0 | 0 | 8 |
| InternScenes commercial-B | 不同商业空间封存场景 | 0 | 0 | 8 |
| **合计** | **六个真实场景** | **16** | **8** | **16** |

住宅和商业候选来自已存在的原生 USD 资产。按固定候选清单检查场景尺寸、材质、碰撞、地面支持、机器人初始姿态、通道宽度、可用目标与相机渲染；冻结 A/B 的具体资产 ID、单层活动区域和 hash。仅改变 spawn、种子或文本不算新场景。新场景准入未完成时，报告具体缺口，不能拿同一场景改名补齐六个。

四类任务为：

1. **语言路线**：按语言中确实要求的地标和顺序前进，覆盖转弯、多房间、长指令与偏航纠正。
2. **目标搜索**：寻找类别、属性或空间关系描述的对象，包含可观察的干扰实例与目标复核。
3. **持续多目标**：一个序列内逐次给出五个目标，保持机器人当前状态与记忆；体现已见目标复用、跨房间移动和重复搜索成本。
4. **主动观察问答**：初始视角无法直接回答的颜色、局部计数或相对关系问题，需要实际移动取得证据。答案正确和导航／观察完成分别记录。

每个开发场景四个 dev 案例分别覆盖四类任务。selection 在四个场景间均衡覆盖，每类合计两个案例；路线、起终点和目标组合与 dev 不同。每个封存场景每类两个案例，共八个，包含真正未参与调优的场景布局。

任务从场景实际可见与可达条件生成，不把隐藏参考路线、作者偏好顺序或无关绕路作为成功要求。接受满足目标的合理替代方案以及保持已经正确的状态。物理目标导航默认停止在目标附近的可达区域并有当前视图证据；具体阈值和接受区域在作者阶段结合对象、G1 clearance 与公开任务语义冻结，不能在见到成绩后调宽。

世界可行性、当前 harness 支持和实测成功分别记录。作者 probe 可用全知 USD、相机和场景编辑，但这些操作不进入正式 trial。

## 8. 统一导航能力、观测接口与 Sonic 验收

### 8.1 公共能力边界

在现有 ClawSpine 通用接口上提供以下能力，名称以实施时统一 schema 为准，不按场景创建 HR：

| 能力 | 输入／输出与限制 |
| --- | --- |
| `observe` | 当前 RGB／depth、协议允许的位姿／本体状态、时间／序列号；不含全场景对象坐标 |
| `query_memory` / 原生检索工具 | 查询或目标图片、候选证据及其来源／时间／位置不确定性 |
| `inspect_evidence` | 按 ID 读取历史实际观察的图片与细节，不访问未来帧 |
| `list_frontiers` | 由已观察深度生成的已知地图探索边界，不查询全知 navmesh |
| `navigate_to` / 短程动作 | agent 选定的局部目标，经已知地图规划；返回真实执行量、受阻和终态 |
| `verify_goal`（如采用） | 基于公开观察组织证据，不向 evaluator 请求答案 |
| `stop` / `answer` | agent 提交结束或回答；语义成功由外层独立判定 |

不提供一键完成整个“找物并导航”任务的黑盒工具。宏动作展开后记录所有 primitive actions、路程与预算；多步动作不计作一次免费移动。

### 8.2 观测与位姿

- 官方线严格按各任务的公开传感器设置开放。训练配置中的 shortest-path／oracle-progress／成功标签从 actor 观察中删除。
- 如 R2R 条件不提供真实位姿，则使用 RGB-D 估计的局部位姿，不把 simulator world pose 注入 memory。估计器和误差条件在基线前固定。
- G1 首版明确采用 episode-relative 理想里程计，并固定相机标定、分辨率和视场；以后定位噪声作为独立鲁棒性条件。
- 关闭正式 actor 的 privileged scene info、第三人称和 reset 工具。任务真值和资产 inspection 不放入 actor workspace。
- 相机、运动与记忆记录绑定同一 instance／episode／clock，避免使用过期图片或上一个 trial 的位置。

### 8.3 Sonic 开发期验收

先完成并保留以下实际物理证据：站立保持、直行 1 m、左右 90° 转向、短航点往返、障碍前停止、局部绕障、取消、动作超时、任务 stop 和 worker 独立释放。

核对真实 Sonic 权重 SHA、encoder／decoder／planner 推理计数、关节与本体变化；不使用静态平移、teleport、附件绑定或无重力控制代替 Sonic。现有伺服里针对 Homie 的 deadzone、最低速度和停稳假设须针对 Sonic 校准，参数集中在控制器配置中。

区分机器人站立控制仍在运行和任务占用资源尚未释放，修复 `pending-drain`／无界等待；不能通过关闭检查把未停止动作标作成功。人工停止和控制权释放独立于模型响应。正式过程中保留物理平衡控制，云推理等待也计入实际时间。

回溯必须通过 Sonic 实际走回合法位置，累计路径与时间，再读取新观察。Uni-LaViRA 的旧 waypoint 证据可启发恢复设计，但不直接假定其实现完成了真实物理回退。

## 9. 原生分发、worker 与部署改造

复用现有 materializer、worker、native-trial 和 collector 的可用部分，增加以下结构：

- Batch 展开维度：`suite × episode × candidate × model × attempt`。
- 公共任务：episode ID、当前公开目标／图片、协议允许的环境和预算说明。
- 私有任务：scene／spawn／seed、goal predicates、参考轨迹、评价参数和源数据证据，只由外层使用。
- Candidate：父代、source snapshot、prompt bundle、module registry、实际模型／embedding 绑定和允许修改范围。
- Receipt：native session／message／tool IDs、body invocation、观察序列、实际模型调用、usage、终态和 release。
- Placement：规范集群名、云／地域／NAS 身份、fileset／数据快照、实际 GPU 型号与 UUID／显存、driver、EGL／Vulkan／RTX 能力、模拟器镜像、CLI／SDK 2.3.0 身份和硬件准入回执。

通过正常 native DSH session create／selectModel／user prompt 路径提交。正式运行由模型自行选择观察、规划和执行工具。GOAT 后续目标按冻结协议作为后续用户输入，不提前暴露整串未来目标。若需要澄清，预注册最多两轮的中立意图答复；答复只解释公共任务意图，不提供私有位置或参考动作。

每个实例独立代码、home、settings、session、端口、cache 和输出；允许只读共享资产。actor 与 privileged simulator／evaluator 分离，避免文件挂载或工具结果意外暴露答案。

冷启动准备属于基础设施阶段。暖启动 watchdog 初始设官方后端 2 分钟、G1 8 分钟，到期生成基础设施失败回执并释放资源；如需调整，仅在正式基线前通过实测冻结。episode 墙钟从 native 公共任务 admission 起计，所有模型、工具和控制等待均计入。

admission 前基础设施失败最多一次自动新 attempt；admission 后的失败不自动 reset 到成功。重试、恢复、人工停止均保留 ID、费用和原因。无法确认 prompt 是否已提交时先查 native 回执，避免重复任务。

## 10. Codex 提出假设并指导 DSH + ClawSpine 演进

### 10.1 固定与可演进范围

B0 前修通基础能力并冻结 Sonic、G1 本体、基础检测、embedding、观察权限、评价器和任务分布。可演进项包括：

- 共同系统提示词和模块／工具使用说明；
- 工作记忆与指令进度；
- 空间记忆的保留、去重、检索呈现与更新策略；
- 历史图像选择和上下文压缩；
- 基于可用观察的探索、局部规划、恢复和目标复核模块。

协议、执行权限、取消、人工停止与诚实资源释放不作为可被候选删除的优化项。机器人运动限制属于配置化 Low Reflex；不把临时任务策略硬编码进通用 Core。

### 10.2 每轮闭环

1. **Codex + GPT-6 提出一个可验证假设**：读取公开 dev 反馈、失败证据与模块档案，明确原因、改动范围、预期收益、对照条件、预算和否定该假设的标准。
2. **Codex 组织实现共同候选**：在独立 workspace 修改提示词／插件，或向开发 instance 分配明确的执行／局部实现任务。DSH 主要执行，不把研究假设生成或演进方向选择委托给 Qwen／DeepSeek。
3. **DSH + ClawSpine 执行**：开发期按约定预算运行任务，产生原生轨迹、工具反馈、提示片段或局部模块；所有失败、reset 和成本保留。开发运行产物只作为候选素材，不自动改变已封存版本。
4. **Codex 审阅并封存**：检查产物的通用性、信息边界、代码和依赖，将有价值的产物提炼为下一共同候选；然后用新的正常 native DSH instance 分别运行两种主模型的开发子集和完整 selection。
5. **确定性评价与汇总**：collector／evaluator 输出分 benchmark／模型的指标、资源与失败分类，dashboard 展示同一数据快照。只在需要解释时按证据 ID 读取具体片段，不重复灌入全部日志。
6. **Codex 决定 keep／revert**：根据预登记规则决定保留、回退、下一假设和是否进入压缩阶段，记录理由；未晋级产物和有价值模块仍保存在档案中。

每代只提交一份共同候选进行完整 selection，两种主模型都运行。模块可形成分支档案，但不自动将胜者整个目录覆盖其他实例。源码清单覆盖实际加载的核心／平台／插件位置，不仅记录 agent workspace 的 hash。

每轮至少保存：foundation、`hypothesis_author=codex`、假设及反证标准、父候选、源码／依赖、prompt hash、实际 load/use、双模型分项 delta、成本和终态、`decision_author=codex`、keep/revert 原因。执行中产物保留 `artifact_author=dsh`、其主模型／instance／episode 身份，以及 `adopted_by=codex` 和采纳理由；Codex 直接编写部分标 `artifact_author=codex`，基础设施修复单列。

正式 trial 中正常工作记忆与工具结果可以随观察更新，但共享系统提示词、通用代码、工具和评价规则保持冻结。正式执行产生的提示或模块只可在 trial 结束后由 Codex 审查进入后续开发候选，不能边计分边推广。上下文重启依靠设计笔记和候选档案交接，继承原 deadline，不重置预算。

**图 3：Codex 假设驱动、双模型比较与封存评测**

```mermaid
flowchart TB
    C["Codex 提出假设与反证标准"] --> I["实现共同候选；审阅 DSH 执行产物"]
    I --> F["封存源码、提示词与依赖"]
    F --> Q["Qwen：dev 与完整 selection"]
    F --> D["DeepSeek：dev 与完整 selection"]
    Q --> S["确定性汇总：效果、token、证据"]
    D --> S
    S --> K{"Codex 按规则决定"}
    K -->|"revert"| R["保留失败与模块档案"]
    R --> C
    K -->|"keep，继续迭代"| C
    K -->|"进入定型"| A["交叉消融与成本压缩"]
    A --> H["冻结 H / E 与推荐规则"]
    H --> T["B0 / H / E 双模型 holdout"]
    T --> Z["揭盲：最终分数、成本与限制"]
```

### 10.3 首轮重点与共同提示词

共同提示词组织为“理解目标与约束 → 检索已有证据 → 获取必要新观察 → 选择短程动作 → 用执行反馈更新进度 → 当前证据复核 → stop／answer”。优先解决提前停止、旧记忆与当前视角不一致、对象位置与观察者位置混淆、无进展循环、路线阶段遗忘和不必要的大上下文。

每个候选只有一套跨两个模型共用的提示词源和插件实现，包括 memory 内部提示、自动加载 skill 和工具说明。允许不同 episode 的任务内容和真实状态不同，允许 provider 协议配置不同；不允许隐藏的模型专用指令、示例、工具描述或外层补答案。

## 11. 评价、固定分母与防止失真

### 11.1 结果指标

- 官方导航按适用协议记录 SR、SPL、NE、OSR、nDTW、SDTW、路径长度与动作数。OSR 不代替真正 stop 的 SR。
- GOAT 按子目标报告 SR／SPL、按模态／类别划分报告，整序列完成率另列；各子目标最短路起点采用协议规定的当前起点。
- G1 补充碰撞、跌倒、错误停止、执行／停止／释放完成率、恢复次数和重复区域访问。
- 私有几何可用于外层最短路估计，但不能流入 agent planner。网格近似按实测 G1 碰撞包络膨胀，记录分辨率和偏差，称 `SPL_grid`，不声称精确连续最短路。
- EQA 报告答案正确、观察／移动证据和预算内提交情况，禁止超时后追加一次补答再计为正常成功。G1 作者 QA 优先选可确定评价的整数／选择答案，避免由主导航模型给自己打分。

### 11.2 状态与分母

每个预登记单元均有记录：planned、not-run、pre-admission infra failure、admitted、timeout、model error、cancelled、completed success／failure。

未执行或 admission 前失败的 `goalSuccess` 为 null，而非虚构已测失败；同时保留固定 planned 分母的 `verified_successes / planned` 保守完成率、执行覆盖率和有效 admitted trial 的 benchmark 指标。不能只报告有效子集而隐去未完成任务，也不能把不同分母的结果当成同一种 SR。

已开始的 GOAT 序列因总预算终止时，剩余子目标按协议记未完成并保留在完整序列分母。模型口头声称成功、工具返回 ok、scheduler SUCCEEDED 或 session settled 都不能替代外层语义判分。

只有完成整套 selection、基础设施覆盖可比较的候选进入选型；缺失结果不能凭“少花 token”晋级。

### 11.3 成对比较与不确定性

B0／H／E 对同一封存任务、seed、预算和观察条件运行；模型与版本交错排程，防止一方独占配额或缓存优势。每次为新的独立 trial，不能用开发结果代替 B0 的封存评测。

报告成对变化与置信区间，按场景／episode 聚类；GOAT 保留整序列聚类。G1 只有两个未见封存场景，明确统计覆盖限制。2 个百分点阈值是本实验观察结果的选型门槛，不等于统计非劣证明。

数据集、场景、本体、传感器或预算不同的结果分表报告，不生成一个混淆条件的“官方总榜分”。

### 11.4 两个固有主脑的独立对比

最终不仅报告系统是否涨分，还必须回答同一套 DSH + ClawSpine 能力在 **Qwen3.8 Flash 与 DeepSeek V4.1 Flash** 下的表现差异。对 B0、H、E 各自给出并列表：每 benchmark／场景／任务族的成功率、路径效率、EQA、错误停止、恢复、调用次数、输入／输出／embedding token、延迟、失败类型及成本，并给出成对差值和覆盖率。

提示词、插件、工具契约、任务／seed、硬件、传感器和预算对齐；每个 instance 的实际主模型身份可审计。模型内报告“同一主脑随套件演进的变化”，模型间报告“相同套件条件下的主脑差异”，不把两者混为同一种改进。记忆的语言增强也随主模型变化，因此模型间结论是主模型绑定的完整执行系统差异，不能声称只改变了最后一步 planner。

两模型共用相同候选，不分别暗调两套提示词。Dashboard 和最终飞书数据表必须保留两个模型的独立曲线及明细，不能只展示平均分或胜者。

## 12. 提示词长度、token 和成本规则

### 12.1 统计范围

| 指标 | 规则 |
| --- | --- |
| 静态提示词长度 | 字符数、UTF-8 bytes、可核验 tokenizer 的 token 数；包含主提示、memory 提示、自动加载 skill 和工具说明 |
| 运行时上下文 | 每请求实际输入长度、平均／p95／峰值；区分固定指令、任务、历史和证据 |
| 实际 token | 主导航、描述、parser、摘要、子代理、embedding、失败重试全部纳入，按角色与 provider 分账 |
| 缓存与 reasoning | 按 provider 字段定义记录；属于 input／output 子集时不重复相加 |
| 缺失 usage | 标明缺失／估算及覆盖率，不当作零消耗 |
| 成本 | Token Plan 使用量／Credits 与普通 embedding 按量费用分别记录；无可靠价格不虚构货币估算 |
| 效率 | 每 episode、每成功任务、整套固定任务的 token、调用数和延迟；零成功时相关比率为不可计算／无穷 |
| 研究成本 | Codex + GPT-6 的假设设计／实现／审阅、DSH 开发执行、部署 GPUh 与冻结推理成本分开，不能把研发开销藏入或移出某候选 |

embedding 实测响应包含文本／图像输入细项及 total_tokens；优先按总量和字段含义统计，不重复添加 image_tokens。普通 embedding 也参与 E 版本的整体降本比较。Dashboard 同时提供可计量的全实验总 token 和上述分项；若外层 Codex 的实际 usage 无法从平台取得，显示该部分未计量及覆盖率，不把部分合计标作无遗漏的总量。定时采集、图表刷新和普通报告渲染不调用 LLM。

### 12.2 内部选型分与 H/E

对每个模型分别计算，仅用于候选选择：

```text
OfficialNav = mean(SR_R2R, SR_RxR, SR_ObjectNav, SR_OVON, SR_GOAT_subgoal)
PhysicalNav = mean(SR_G1_route, SR_G1_search, SR_G1_multigoal_subgoal)
NavigationScore = 0.5 * OfficialNav + 0.5 * PhysicalNav
```

H 为 selection 上共同表现最好的候选：晋级须两个模型各自 NavigationScore 均不低于 B0，再按两模型平均 NavigationScore 最高选择；同分依次看 EQA、路径效率、总 token 和提示词长度。没有候选满足晋级条件时 H=B0。

E 相对 H 必须同时满足：

1. 两个模型各自 NavigationScore 的下降均不超过 **0.02，即 2 个百分点**。
2. 两个模型各自在同一完整 selection 清单上的累计总 token 均不超过 H 的 **70%**。
3. 官方和 G1 EQA 的各模型表现不因压缩退步超过 2 个百分点，避免省略问答能力来节省成本。
4. 评价覆盖、任务分母、执行与观察条件一致，无缺失 usage 造成的虚假低消耗。

满足时推荐 E，同时交付 H；否则推荐 H。选择只使用 selection，H／E 的实现与推荐规则在封存测试前固定。封存测试披露条件是否得到验证，不再据其结果调参、挑种子或寻找另一个候选。

这两个内部宏平均分只服务实验选型；公开报告仍保留每 benchmark／场景／模型的原始指标。

## 13. 消融与候选证据

在 selection 或单独预登记的开发诊断子集完成：

- P0 + M0：初始提示词与初始模块。
- P1 + M0：提示词改动的贡献。
- P0 + M1：模块改动的贡献。
- P1 + M1：共同演进结果。
- GOAT 的无检索记忆、keyframe RAG、Astra 对照，保持模型、感知和底层动作条件相同。
- 任务清单、恢复、stop 复核的定向关闭实验。
- 相同合法观察前缀的检索诊断，分析证据保留、检索呈现与实际使用的差别。

每项消融明确改变了什么、未改变什么、是否重新执行闭环和成本差异。既有论文结果仅作为设计依据，不填入本轮结果表。控制器或基础感知变化后重建相关对照，不把全部涨分归因于提示词。

## 14. 并发、时间预算与执行顺序

### 14.1 数据就近、硬件适配与调度

#### 14.1.1 任务与 GPU 选择矩阵

| 工作负载 | 数据优先位置 | 首选资源与准入要求 | 不满足时的处理 |
| --- | --- | --- | --- |
| manifest、任务编译、静态检查、结果汇总 | 对应数据所在 NAS | CPU／开发环境；不因存在 GPU 池而无理由占卡 | 保持数据就地，只搬小型清单和结果 |
| Habitat：GOAT／OVON／R2R／RxR／ObjectNav／MP3D-EQA | 上海 HM3D／MP3D NAS | `aliyun_sh_h100` 是数据就近候选；必须通过实际 H100 容器的 EGL／OpenGL、RGB-D 与碰撞／导航闭环验证 | 先查询同云同地域是否新增兼容 GPU 池；没有时才同步冻结的必要子集到合适站点 |
| G1 + Sonic + Isaac Sim RGB-D | USD、机器人资产和 Sonic 权重实际所在 NAS；当前主要为百度北京 | 在 `baidu_bj_4090` 与 `baidu_bj_rtx6000` 中选通过完整场景／传感器验收的 RTX 卡 | 大场景显存或渲染吞吐不够时优先同 NAS 的更大显存 RTX；不能为适配卡而暗改已冻结相机／场景 |
| EB-Navigation / AI2-THOR | 它自己的场景 cache 与可运行镜像所在站点 | 需要单独的图形／headless 验收；可在通过验证的 RTX worker 上回归 | 不默认套用 Habitat 的 H100 结论；只迁移所需小型回归资产 |
| YOLOE 等固定感知 | 随对应 simulator | 使用已分配 worker 的 GPU／CPU，并计显存和时间 | 新增 GPU 服务也计入八卡总上限 |
| 主语言模型与 embedding | 指定云 API | Token Plan 主模型、独立百炼 embedding；不申请本地模型服务 GPU | 按云端限额调并发，不拿更多本地卡掩盖 API 瓶颈 |

**H100 与 G1 渲染的边界**：NVIDIA Isaac Sim 5.1 的官方要求明确不支持无 RT Core 的 A100／H100。对本轮包含 RGB-D／RTX 相机的 G1 任务，H100 不能通过“CUDA 可用”“显存更大”或纯物理 headless 运行替代 RTX 渲染验收。4090、RTX 6000 Ada、RTX PRO 6000 等仍需与实际固定的 Isaac Sim、驱动和容器组合检查；PRO6000 也不是只凭名称就可准入。[Isaac Sim GPU 要求](https://docs.isaacsim.omniverse.nvidia.com/5.1.0/installation/requirements.html)

Habitat 的渲染栈与 Isaac 不同，不能把上述 RT Core 限制直接等同于 Habitat 不可用，也不能反向保证 H100 已可用。现有历史场景加载报告只证明当时的运行条件，实际 H100 worker 的图形栈与性能通过下列门槛后，才判定它足够承担官方线。[Habitat-Sim](https://github.com/facebookresearch/habitat-sim)

**图 4：数据就近、GPU 准入与必要子集迁移**

```mermaid
flowchart TB
    A["确认数据所在 NAS 与 manifest"] --> B["查询同云、同地域 GPU 池"]
    B --> C{"任务与模拟器"}
    C -->|"官方 Habitat"| H["上海 H100 候选：验证 EGL / RGB-D"]
    C -->|"G1 + Sonic / Isaac"| R["USD 所在站点 RTX 候选：验证 RTX 渲染"]
    H --> G["实测闭环、显存、吞吐与 ETA"]
    R --> G
    G --> J{"兼容且满足预算？"}
    J -->|"是"| P["冻结 placement 并按配额扩容"]
    J -->|"否"| K["先查同站兼容池"]
    K -->|"仍不可行"| M["估算并迁移必要冻结子集"]
    K -->|"有可用池"| G
    M --> N["核验目标 NAS、校验和与依赖"]
    N --> G
```

#### 14.1.2 单卡硬件准入与吞吐检查

在大量占卡前完成 CPU 预检，再对每一种计划使用的“站点 × GPU 型号 × 模拟器镜像”运行一个有界单卡检查：

1. 记录 `nvidia-smi` 的真实 product name、UUID、总显存和 driver，核对作业 GPU 归属、容器图形库与实际 NAS／fileset 身份；不能只看 SSH 开发机或 scheduler 的池名。
2. Habitat 加载本轮真实 HM3D 和 MP3D 样例，获得实际 GPU 渲染的 RGB 和有限有效深度，执行移动／旋转／碰撞／stop，核对动作后图像和位姿变化；检查 EGL／OpenGL device、headless 扩展与 CUDA 设备一致，防止 CPU 软件渲染或错误 GPU 回退。
3. Isaac 使用本轮固定版本的 compatibility checker／等价运行时检查，在真实六场景中验证 RTX RGB-D、G1 物理步进、Sonic 推理和停止／释放。最大场景在冻结传感器设置下做至少十分钟连续采样，记录峰值 VRAM／RAM、渲染延迟、物理步频、real-time factor、崩溃和 OOM。
4. 记录冷／暖加载耗时、NAS 读取等待、观察和工具 p50/p95、每 episode 墙钟、API 等待和 GPU 利用率。初始单 worker／卡，峰值显存预留至少 15% 余量；不足时改用合适卡或降低实例并发，不能在正式比较中降低感知质量。
5. 用实测吞吐与可申请配额计算全部 B0/H/E 队列 ETA。只有传感器、物理真实性、独立释放和时间预算均满足，才扩容；GPU 显存容量或空闲卡数本身不是通过标准。

4090 能承载某些场景，不代表六个场景都能承载；`rtx6000`／PRO6000 的优势由实际显存余量、渲染吞吐和价格体现。优先选择数据本地且满足门槛的资源，再在这些资源中比较“完成一次有效 trial 的成本”和排队时间。B0 前冻结每个 cohort 的硬件／镜像配置，B0/H/E 成对运行使用同一硬件条件；中途换型号须建立新硬件条件并重跑受影响对照。

#### 14.1.3 总并发与动态配额

最多同时使用 8 张 GPU，初始按 2 → 4 → 8 扩容。预算中的“官方五卡＋物理三卡”仅是完成时间测算示例，不是必须占用五张 H100 和三张 4090 的固定指令。最终 placement 根据数据所在 NAS、上述兼容性、实测吞吐、云 API 配额和当前排队决定；可以在同站 4090／rtx6000 池间选择，也可以调整两条线的卡数，但不超过八卡及既定总预算。

两个模型在每条线中获得相同累计任务配额，奇数 worker 轮转排程。上海官方队列先完成时及时释放 H100，将空出的预算用于仍需资源的、已验证 RTX 物理队列；不能为了填满预算而空占卡。尚有 GPU 空闲也不自动增加本地模型服务或改为权重训练。

每个阶段提交前，用 2.3.0 CLI 查询规范集群名、空闲／配额、当前自有作业与可用 GPU 信息。优先一卡独立 trial 的 shell／parallel_map，不是 DDP／多卡权重训练；单任务只有实测证明有收益才增加占卡。保存 CPU、RAM、共享内存、容器镜像、GPU 数及输出目录，避免只申请 GPU 而遗漏图形驱动和文件系统条件。

扩容条件还包括 native image → action → updated image → model 的真实闭环、无共享写入或 renderer 抢卡、取消后独立释放。不借 SSH 开发机绕过调度资源核算，不停止其他用户的作业。

#### 14.1.4 fileset beta、跨站迁移与 cron 同步

使用平台 2.3.0 的 fileset 数据／文件管理能力组织源数据、准备区、不可变发布区和结果。具体创建、挂载和 cron 同步命令在实施时读取 2.3.0 help／schema；beta 能力仍须验证权限、完成状态、增量／删除语义和恢复行为，不能假设自动同步等于内容一致。

数据和合适 GPU 不在同站时，按以下顺序处理：先查同云同地域的兼容池；确无可用兼容池或无法满足 deadline 时，估算必要子集的字节数、复制时间和接收站性能，才迁移被冻结实验需要的场景、纹理、navmesh、annotation 与依赖。比如要把上海某 HM3D 场景用于 Isaac G1，必须送到已验证 RTX 资源所在站点，而非强行在 H100 上关闭真实渲染。

跨站迁移写入新的 staging fileset／版本目录，生成相对路径、大小、SHA256、split／episode 和许可证来源清单，目标端核验后发布不可变版本。优先平台 fileset 同步；当前账户未开放时由平台现有流程协助，或使用已获授权的非破坏性传输。不得使用删除式同步覆盖共享源或现存运行目录。

cron 仅用于准备区镜像、结果备份和后续数据到达通知。**正式 trial 只挂载已封存版本；定时同步不得更新它正在读取的场景、任务、权重或代码。** 新同步内容进入新版本，后续实验显式选用。目标未校验完成就不启动依赖它的 GPU 作业，也不为等待迁移持续占卡。一次性只读子集交付足够时，不为了使用新功能强行创建 cron。

#### 14.1.5 平台 publish 与 MIL / SIL

用户提供的 2.3.0 发布流程为：模型 publish 触发 GitLab MR 和 MIL／SIL 检查，达标后具备合入条件。本轮以提示词／插件演进为主，不训练模型权重；每代“发布候选”指实验内部的不可变源码／配置包，不默认调用平台模型 publish，也不让开发循环逐代触发 MR／CI。

若最终产物需要走平台模型发布，先核对该产物类型是否受支持、目标仓库／分支、MIL／SIL 配置及发布权限，将发布作为独立 release 阶段；验证通过不等于已自动获准合并。平台 CI 和检查消耗的 GPU、时间、结果与本实验账户用量一并记录，避免在八卡上限之外启动隐形评测。平台 MIL／SIL 结果作为额外发布证据，不能代替本计划的导航 benchmark 成绩。

### 14.2 样本与 GPUh 预算核算

任务时限折算按一个运行单元占一张 simulator GPU 计算；这是容量规划上界，不是已测消耗。启动清理按 30% 预留，实际运行按账本计量。H100、4090 和不同代际 RTX 6000 的 GPUh 分型号／站点单列；总和只用于八卡／576 GPUh 上限，不能把一小时不同型号的性能或价格当作相等。另记排队、fileset 迁移、CPU／内存／NAS 使用、云 API 与已发生的平台 CI 成本。硬件适配和迁移准备纳入集成预算；冷／暖吞吐变化后在同一上限内重算，不自动扩大预算。

| 阶段 | 运行单元 | 任务时限折算 GPUh | 含预留的预算 GPUh |
| --- | ---: | ---: | ---: |
| 集成、场景准入、控制 probe | 依实际准备工作记录 | — | 64.00 |
| B0 完整 dev + selection，两个模型 | 228 | 48.40 | 62.92 |
| 每代开发子集 + 完整 selection，两个模型 | 152／代 | 32.27／代 | 41.95／代 |
| 最多三代合计 | 456 | 96.80 | 125.84 |
| 压缩与定向消融 | 固定诊断清单 | — | 40.00 |
| B0/H/E × 两模型完整 holdout | 456 | 96.80 | 125.84 |
| EB 回归及余项 | 按实记录 | — | 5.00 |
| **计划合计** | 不含 probe 的数量见各行 | — | **423.60** |
| **绝对上限** | 最多 8 卡 × 72 小时 | — | **576.00** |

每代开发子集每模型为 R2R 8、RxR 4、ObjectNav 4、OVON 8、GOAT 2 序列、EQA 4、G1 8，共 38 单元；selection 也为 38。因此每代两个模型的开发与选择共 152 单元。开发子集在已冻结 dev 池中轮换，不引入封存任务。

完整 holdout 是每模型 76 单元 × 两模型 × 最多三个版本 = 456。H=E 或 H=B0 时按源码／配置身份去重，不能把同一执行伪装为独立重复。按原任务墙钟上限、五个合格官方 worker／三个合格物理 worker 与 30% 预留计算，官方线约 17.68 小时，物理线约 12.48 小时。这是资源到位时的排程估算，不是 H100／4090 已达到该吞吐的结论；单卡准入和 burn-in 后用实际硬件重新证明能放入 T46–70 窗口。若合格资源不足，先减少演进轮次、提前冻结和启动封存评测，保留任务分母与原总预算。

### 14.3 72 小时进度安排

| 时间 | 工作与出口 |
| --- | --- |
| T0–12h | 独立快照；md-ak 2.3.0 与 NAS／fileset 核验；H100-Habitat、RTX-Isaac 单卡准入；模型／embedding 与六场景控制验收；并行搭建 dashboard 最小版、局域网边界和事件采集 |
| T12–24h | 冻结任务、传感器、预算、评价器和 B0；完成双模型基线；dashboard 对账、模型对比、token 台账和首批 demo 播放验证 |
| T24–40h | Codex 提出假设和组织改进，DSH 执行，Codex 审阅采纳并筛选；按 ETA 最多三代比较；每轮调试 dashboard 的数据和展示 |
| T40–46h | 提示词／上下文压缩、定向消融、选择 H/E，冻结最终候选与推荐规则 |
| T46–70h | B0/H/E 的双模型完整封存评测，持续检查基础设施与证据完整性 |
| T70–72h | 审计、统计、图表、提示词／模块与 dashboard 打包；从同一快照生成本地、看板和飞书最终完整数据报表 |

T0 是正式启动记录时间，不是此次写计划或能力探针的时间。编码、CLI／镜像准备、排队、数据迁移、API 等待、构建、启动、失败和重试均计入 72 小时，不以 agent 上下文重启延长实验。GPUh 按实际分配卡数乘分配墙钟计，排队和未占卡的 CPU／传输时间单列；本轮使用训练平台调度独立 embodied 试验，不额外启动 DDP 或模型权重训练。

Dashboard、collector、视频转码和普通报告主要使用 CPU／已有观测，不额外长期预留 GPU；其开发验收纳入集成预算，已发生的资源和外层审阅 token 单独记账。不能用看板建设挤占封存评测预算，优先交付可复用的最小完整监控能力。

首轮 smoke 后用实际吞吐重算 ETA。第三代只有在不挤占封存测试预算时启动；连续两轮 selection 无改善可提前结束搜索。时间不足减少未开始的演进代和非必要扩展，不能临时缩小 holdout 分母。预算耗尽或 deadline 到达时停止自有任务、确认释放、保留未完成状态，不继续跑到成功为止。

## 15. 验收测试与故障处置

### 15.1 软件和接口验收

- 主模型的 text／image／JSON／tool／stream 与真实 model ID，所有 memory 生成请求均绑定主模型。
- embedding 原生请求、文本和图像向量、768 维一致性、索引重建、归一化、批处理和失败回执。
- 原生 memory 工具确实返回图片证据和深度／位姿来源；空记忆、服务失败、过期快照显式报告。
- episode 清空、GOAT 序列保留、观察前缀限制、跨模型缓存隔离。
- 观测白名单无 oracle／未来帧／私有参考路径；actor 文件与外层 evaluator 分离。
- 宏动作展开后的步数、路径、时间和取消归属准确。
- 官方 evaluator 对已知正负例、边界距离、错误 STOP 和超时行为符合协议；G1 evaluator 能拒绝隔墙“靠近”、错误实例和无当前可见证据的假成功。
- source snapshot／manifest、实际模块加载、候选回退、重启预算和重复提交防护。
- worker 启动、端口、cache、renderer 与取消释放隔离；原工作区开发与测试不受影响。
- 2.3.0 CLI／SDK 真实版本、新集群名解析、同云同地域 NAS／fileset 挂载、跨站 manifest 一致，以及 cron 不改写已封存输入。
- H100-Habitat 实际 RGB-D／EGL 闭环和 RTX-Isaac 图形／物理／Sonic 联合验收；实际 GPU 型号、显存余量、冷暖吞吐与整套任务 ETA 有证据，非仅 CUDA 检查。
- token 聚合覆盖全部请求，缓存和 reasoning 不双计；汇报重试不重复追加同一时间段。
- 同一 instance 的 HR、子代理、memory 和工具生成请求模型一致；新 instance 才能选择另一主模型；两模型对比可按同一候选和任务配对。
- Dashboard 在另一台受信局域网机器可访问，非允许网段被拒绝；无公网监听／隧道／路由映射，页面、API、视频都不含密钥或控制接口。
- 看板事件重复／乱序／断线／重启后指标仍与账本一致，过期数据显式标注；封存结果在揭盲前从 API、曲线、标题和视频缩略图共同屏蔽。
- Demo 播放、报表导出、三处快照 ID 一致、自适应主线程监看和事件告警去重通过验收。

先运行与修改相关的单元／集成检查，再运行仓库要求的 `pnpm check`。GPU、Isaac 和云模型的闭环验收单独记录，不能由便携测试替代。无需为了文档或低影响改动增加镜像实现的测试。

### 15.2 实验中断和恢复

基础设施问题与模型策略失败分开分类。外层需要修代码或场景时结束当前版本，保留 attempt 并发布新快照；不把修复后的成功回写到旧 trial。正式过程中人类停止、跌倒、碰撞和资源释放异常均留记录。

受影响且未开始的任务可暂停调度。恢复前重新核验实例身份、配置和观测；只有明确的 admission 前基础设施重试遵守一次自动重试规则。正式失败后的再尝试是另一个记录，不替换原结果。不得停止其他用户或其他任务的作业。

## 16. 精简日志、证据与结果记录

每个 trial 必留：配置和源版本 manifest、公开任务文本、native session／message／tool lineage、真实模型与 usage、实际被模型读取的图片、紧凑位姿轨迹、关键 body 事件、stop／release、外层 verdict 以及失败原因。

具体保留策略：

- 原生模型／工具记录压缩保存一份；精简导出只引用序列号和附件 hash，不反复复制 base64。
- 图片按内容 hash 去重，保留实际输入和少量必要的物理判分证据；关闭无用途的周期背景截图。
- 路径长度按仿真控制步在线累计，另以仿真时间 5–10 Hz 保存精简 pose／yaw；不依赖稀疏墙钟日志估计 SPL。
- 碰撞、跌倒、受阻、stop、取消和释放采用事件记录；不持续转储所有关节和所有传感器帧。
- simulator stderr／调试输出采用有界环形日志，异常时保留尾部；清理只针对已终止的本实验 scratch。
- 为预登记代表案例录制少量真实执行视频，生成 dashboard 的 30–90 秒快速 demo，包含有代表性的成功和失败；展示倍速／剪辑标记并保留原始时间映射。模拟器相机视频与 DSH 窗口录像分别标识，不能把重放称作原始现场录像。
- 每代生成一份 comparison、候选谱系和晋级理由；保留失败、零收益、未运行与超时，不以“无效日志”为由删除必要证据。
- 报告表与机器可读 JSON／CSV 一致；曲线按实际累计墙钟、GPUh、token 和候选版本绘制，不用选择性成功片段拼出涨分。

## 17. 专用 self-Evolution dashboard

### 17.1 长期基础设施与实现边界

建设独立、可复用的只读 self-Evolution dashboard，作为未来多轮 embodied 演进的监看基础设施。它与 native DSH 的机器人操作界面分离：现有 `dsh-ui` 包含会话提交、设置、stop／resume／reset 等能力，不能把整个 DSH 服务直接开放到局域网来充当看板。

实现放在独立实验副本的可复用 dashboard package，使用现有 Node 24／React 工程基础；后端读取标准化运行事件和只读结果投影，SQLite 保存本地可重建索引，原始 JSONL／manifest 仍是证据来源。复用现有 collector 的 attempt／分母语义和 native usage 提取能力，泛化其旧任务假设；不新建机器人控制 API。

worker 事件经外层 collector 增量收集，按 `event_id`／源序列去重并绑定 run、generation、candidate、instance、model、suite、episode 和 attempt。跨站只汇集必要的事件、指标和按需媒体，禁止反复传输完整日志或场景。展示 API、报告器和飞书同步器消费相同版本的 `report_snapshot`，不各自重新实现计分。

**图 5：同源证据驱动的局域网看板与飞书文档**

```mermaid
flowchart TB
    W["worker 事件、usage 与轨迹"] --> C["collector：增量、去重与聚合"]
    C --> S["版本化 report_snapshot"]
    W --> M["已有相机帧：典型短视频与 media manifest"]
    S --> D["局域网 dashboard：只读展示"]
    M --> D
    S --> L["本地报告、数据表与静态图"]
    S --> P["四小时进度与最终报表"]
    P --> F["飞书进度文档：同一快照"]
    D -->|"仅记录内网链接"| F
    A["本地计划 Markdown 与 Mermaid"] --> U["用户确认后的方案同步"]
    U --> G["飞书方案镜像：完整正文与图"]
    L --> F
    D --> N["指定私网地址与受信网段；无公网服务"]
```

### 17.2 看板内容与口径

| 页面／能力 | 必须呈现的内容 |
| --- | --- |
| 实验总览 | T0、deadline、当前阶段、计划／已 admission／完成／未运行数量、当前 B0/H/E、剩余预算和数据更新时间 |
| 涨幅与模型对比 | 两模型各自的 SR、SPL、NE、nDTW、GOAT 子目标与 EQA 曲线；相对 B0 的百分点变化、成对差值／置信区间；按 benchmark、场景、任务族、候选筛选 |
| token 与费用 | 实验可计量总量、分模型／角色／阶段的输入输出、缓存、embedding 和重试；usage 覆盖率、普通 embedding 费用与 Token Plan 用量分账 |
| 执行进度 | worker／instance 模型、运行或排队、各 attempt 终态、heartbeat／stale、失败分类、GPU 型号／站点／GPUh、ETA 与资源释放 |
| 进化谱系 | Codex 的假设、父候选、改动、DSH 产物来源、采纳理由、keep／revert、双模型对照和下一步；能链接实际证据 |
| Demo | 典型任务短视频、任务目标、实际主模型、candidate／trial ID、动作／结果、倍速与源时间；允许快速筛选成功、失败和恢复案例 |
| 报告与同步 | 四小时进度文本、版本化数据表、最终报告、CSV／JSON 下载、飞书链接、snapshot ID／同步时间／失败状态 |

固定分母完成率、有效试验成功率、基础设施失败和缺失结果分开显示。B0 为零时不制造无穷“相对涨幅”，报告百分点和原始分数。试验未完成或数据迟到显示缺失／等待，不显示成绿色成功。封存集揭盲前只显示工作量、健康、费用和完成进度，隐藏成绩、目标答案、逐题内容及可能泄漏的 demo 标题／缩略图；被测 instance 不获得看板访问凭据。

### 17.3 只开放局域网

部署时从实际路由和网卡中确认公司／实验室受信局域网地址，显式配置 `DASHBOARD_BIND_IP`、端口和 `ALLOWED_LAN_CIDRS`。默认只读端口拟用 8895，若冲突在部署 manifest 中记录新端口。监听指定私网地址，结合主机防火墙／反向代理只允许实际受信子网；不能仅写“0.0.0.0 即局域网”，也不能把整个私有地址空间都视为可信。

不创建公网 IP 绑定、NAT／路由器端口映射、公网反向代理、隧道或 Sites 托管。若使用容器，宿主端口也必须绑定该内网地址；IPv6 同样限制。需要登录时使用私有只读凭据／会话，密钥不进 URL、日志和前端包。所有前端资产本地打包，不依赖外部 CDN 才能查看。

API 和视频路由只读取脱敏、白名单路径下的投影和媒体，不代理原始 DSH 端口、不提供执行 shell／提交任务／reset／stop 的接口，不暴露 provider 配置或任意文件。验收必须有另一台受信局域网主机的访问成功证据、非允许网段拒绝证据，以及实际 listener／防火墙记录。只能本机访问时不标为“局域网验收通过”；网络条件不足时明确记录，不通过开公网解决。

### 17.4 典型 demo 与展示成本

在基线前按任务族和模型预登记少量代表运行，另保留有解释价值的新失败／恢复类型。优先复用已有相机帧异步录制，预览采用轻量分辨率与按需加载，CPU 转码和后台工作设置并发上限，不阻塞仿真控制或模型输入。

Demo 目标时长 30–90 秒；长任务可倍速或截取关键段，必须标注原始时长、剪辑／倍速、真实 trial ID、模型、候选和外层结果。没有成功证据就不生成“成功演示”标题。原始证据和快速视频分开保存，通过 media manifest 对应；缺失原录像不能用新重放冒充。

视频默认仅在局域网看板存储与播放。飞书同步任务说明、结果和局域网链接，外网不可达的链接明确标注；不为让飞书抓取视频而对公网开放服务。

### 17.5 调试、复用与生命周期

T0–12h 交付事件采集、状态／token／模型对比和 LAN 部署的最小版；基线结束时与原始 ledger 对账并验证 demo；每代结束检查新增指标、失败显示、性能和同步，持续修复看板。看板代码单独版本化，修展示不修改 admitted trial 的候选、观察或 evaluator。

验收包括：重复／乱序事件幂等、半写文件和断线恢复、进程重启后重建、缺失 usage、stale 数据、并列模型表、视频播放与范围请求、报告导出和 holdout 屏蔽。发现聚合计算错误时发布修正后的 snapshot 和说明，不能偷偷重写已发生的 trial 事实。

组件按运行 schema 接收多个实验，不把本轮路径、场景或模型名硬编码进 UI。交付安装、配置、schema migration、备份恢复与运维说明。T72 停止本实验作业和周期报告，看板仍可作为局域网只读历史入口保留，后续 run 复用；后端／UI 刷新不消耗 LLM token。

## 18. Codex 主线程的自适应低频监看

### 18.1 高频采集与低频决策分离

worker heartbeat、事件收集、图表刷新和普通报表由持久程序完成。collector 默认每 30–60 秒检查增量／完成事件；看板只在可见时以约 5–15 秒刷新已聚合状态或接收事件，隐藏页面降低频率。这个频率不触发 Codex 或其他 LLM 调用。

Codex + GPT-6 主线程只在需要提出假设、判断候选、诊断异常、处理用户输入或到达预计阶段检查点时读取紧凑摘要。不会为了显示“仍在运行”而频繁调用集群、截图或读取完整对话。完成通知／告警通过实际可用并已验证的事件机制送达当前任务；在 T0 验证通知链，不能仅启动了后台脚本就假定主线程一定会收到通知。

### 18.2 按任务长度选择检查间隔

| 状态／预计剩余时长 | Codex 常规检查策略 |
| --- | --- |
| 新基础设施或刚恢复，尚未确认健康 | 首次 2–5 分钟检查；连续健康后立即退出高频阶段 |
| 单项或短批次不超过 20 分钟 | 等待完成事件，兜底检查约 5–10 分钟一次，避免每几十秒重新推理 |
| 稳定批次约 20 分钟至 2 小时 | 根据剩余时长取 15–30 分钟一次，只读增量摘要 |
| 稳定长批次超过 2 小时 | 约 30–60 分钟一次；连续两个窗口无待处理变化可延长至 60–90 分钟，但不越过关键截止点 |
| 一代完成、候选可选型或进入 T46／T70 等阶段 | 由事件触发一次综合审阅，处理后重新计算下一次检查时间 |
| 跌倒／停止释放异常、持续服务故障、卡死、预算将超限 | 确定性监控立即报警，主线程按严重程度提前处理；同一原因合并去重 |

下一检查时间结合任务 wall cap、该队列近期 p95 完成时长、剩余预算和 `next_expected_event_at` 计算；记录 `next_review_at` 和原因。单个普通失败进入失败汇总，重复／系统性故障或需要干预时才提前唤醒，不把每个 trial 的每次工具调用都升级为事件。

底层安全停止、watchdog 和资源释放由 body／协调器确定性处理，不依赖 GPT 主线程是否正在等待。等待采用持久调度或事件通知，不使用反复发起 LLM 轮次来模拟定时器；若平台唤醒链不可用，明确设置可执行的兜底检查并在 dashboard 标出监看状态。

**图 6：确定性持续监控与 Codex 自适应审阅**

```mermaid
flowchart TB
    W["worker heartbeat 与运行事件"] --> C["持久 collector / watchdog"]
    C -->|"需要底层处置时"| S["确定性停止、资源释放与状态更新"]
    C --> D["dashboard 刷新与定时报告"]
    C --> E{"需要外层审阅？"}
    E -->|"普通增量，无待处理变化"| Q["更新游标，等待下一事件"]
    Q --> C
    E -->|"系统异常、阶段完成或用户输入"| A["合并去重后触发摘要"]
    T["按任务时长、p95、预算计算 next_review_at"] --> A
    A --> R["Codex 读取紧凑摘要"]
    R --> X{"需要诊断或决策？"}
    X -->|"是"| I["定向读取证据并采取轮间行动"]
    X -->|"否"| T
    I --> T
    S --> W
```

### 18.3 每次读取与 token 预算

普通检查摘要控制在约 1500 token 内：相对上次游标的完成／失败增量、当前候选、双模型分项变化、费用／预算、异常组、最多三个代表证据 ID 和下一预计事件。无变化只推进游标，不重复加载全文或发送无内容状态更新。需要诊断时按 run／episode ID 定向读取，并记录展开原因。

主线程检查次数、检查间隔、摘要大小及可取得的外层实际 token 纳入研究成本。每轮回看监看开销，若大量检查没有决策产出则延长间隔。四小时飞书更新由程序按同源快照生成，不要求 Codex 为每次固定汇报重新读一遍所有试验；有新的判断时才写增量解释。

## 19. 本地、Dashboard 与 SoarLab 的内容一致性

### 19.1 两个文档的职责与当前同步状态

- **方案镜像**：[SoarLab「任务计划」](https://example.feishu.cn/wiki/XmNdw6RS6ihImmkgCy4cb08FnWh)，document ID `HSJqd3S7No46UEx1sy4cUJTynxc`。承载本地这份完整开发计划，保持正文内容一致。
- **执行进度与最终报表**：[SoarLab「进度追踪」](https://example.feishu.cn/wiki/PJlywwEU3iya2YkIDBfcdd4QnXc)，document ID `OOuRdNbNKoMJjbxP6gOcWrvTnlc`。承载本轮 run 的四小时记录、解释、demo 索引和最终数据报告，并链接已确认方案。

**本方案已获用户确认，本次授权同步完整正文和 Mermaid 图。** 方案镜像使用 `soarlab` 用户身份发布，同步结果以回读校验回执记录；执行期常规四小时报告按已授权流程发布，无需逐条重复确认。后续需要审阅的实质方案变更仍先更新本地稿，再按用户授权同步。

### 19.2 同源数据和同步验证

本地 Markdown 是方案正文源；`report_snapshot` 是指标表、图表、进度文本和最终报告的数据源。每份快照绑定 source manifest、候选／模型、分母、usage 覆盖率、生成器版本和内容 hash；dashboard、本地报告和飞书使用同一 snapshot ID，不各自手工改数。

首次方案同步保留完整章节、表格、代码块、Mermaid 图和引用，不只发摘要。本地 Markdown 中的 Mermaid 是图的唯一源码；飞书展示对应的 Mermaid 画板，回读检查图源码／节点及正文内容，不把未渲染的代码块当作图已同步。同步前检查页面现有内容，使用用户身份 `--profile soarlab --as user`，只更新本方案所属内容；写入后读取校验正文、表格和关键字段，记录本地 hash 与飞书 revision。格式转换造成的 Markdown 转义差异可以规范化比较，但不能遗漏实质内容。API 使用幂等版本／时间段标识，未变化不重写全文，失败有界重试并显示待同步状态。

Dashboard 的进度文字、假设／采纳理由、问题及下一步直接来自同一轮次笔记；飞书四小时更新复用该文字和对应快照。计划发生需用户审阅的修改时先更新本地待确认稿，避免未确认就循环调用飞书；普通运行进度和报表不改变已确认方案。

### 19.3 四小时更新与最终报表

- **T0**：在进度文档建立 run 章节，记录实际开始／截止时间、已确认方案版本、dashboard 局域网入口、源码／数据／硬件版本和预算。
- **T+4、8、12……72h**：共 18 次定时更新，记录阶段、计划与完成分母、候选／prompt hash、两个模型的指标和变化、token 与 embedding 费用、分站点 GPUh、ETA、问题和下一阶段；停滞也如实记录。
- 对封存集，揭盲前 dashboard／飞书／主线程摘要只提供进度、健康和费用，不通过曲线、文字或视频侧漏成绩；开发集和选择集的成绩、涨幅及失败分析照常用于展示和 Codex 选型。
- **T72 最终报告**必须把主要数据表直接写入文档：B0/H/E × 两模型 × benchmark／物理任务族的成绩与覆盖率，成对变化／置信区间，提示词长度和 token，E 的 2pp／30% 门槛，消融、资源账本、失败分类、候选采纳记录和典型 demo 说明。不能只留下一个 dashboard 或 CSV 链接；完整逐题 JSON／CSV 与同源静态图表作为可下载补充。
- 视频默认保留局域网访问，飞书标注内网链接的可达范围；不把看板搬到公网来实现媒体预览。
- 使用持久化同步程序和本地 outbox，以 `run_id + slot` 定位唯一时段报告，`snapshot_id` 表示该报告的修订版本；更正时更新已有报告块并保留修订记录，不重复追加同一时段。同步失败不阻塞导航和停止处理。T72 后结束本轮周期发布，保留最终快照和历史看板。凭据失败保留待同步内容，不切换 bot。

方案镜像同步与实验启动分开记录：本次同步已获用户授权；正式启动后才开始实验 T0、进度时钟和周期报告。

## 20. 完成判据、交付目录与研究结论

完整交付应同时具备：

1. 六项官方任务的固定子集可执行，六个 G1 场景各自具有加载、世界可行性和物理闭环证据。
2. 两个模型分别有从 native 用户任务到观察、真实 Sonic 移动、停止和独立目标确认的成功例；若某项未达到，单列未满足项及证据，不把单个成功概括为整套跑通。
3. 预登记的 B0/H/E 封存任务均有明确终态，缺失项保留，结果和成本可从原始证据复算。
4. H/E 提示词、模块、语言模型和 embedding 配置完整可复用，明确推荐版本是否满足 2pp／30% 门槛。
5. 提示词、模块和记忆贡献有消融支持；Codex 假设／决策与 DSH 执行产物的来源、采纳和验证有独立版本记录。
6. 原工作区可继续开发和测试，实验资源正常释放，无密钥或大资产进入源码包。
7. 本地、dashboard 与 SoarLab 的方案／报告快照一致，文档包含最终主要数据表、两个主模型的独立对比、失败、成本、限制和建议。
8. self-Evolution dashboard 通过真实局域网访问、非允许网段拒绝、统计对账、视频播放和重启恢复验收，可作为后续演进基础设施复用。
9. Codex 主线程的检查记录体现随任务时长自适应和事件驱动，无高频重复读日志造成的无效 token 消耗。

交付包包括 `README`／复现命令、冻结 suite manifest、候选源码与依赖、完整 prompt bundle、模型与传感器配置、逐题指标、usage 台账、候选谱系、消融、dashboard 源码与 schema／局域网部署说明、自适应监看与同步程序、demo 清单、最终 report snapshot 和待解决事项。实验副本维护 `progress.md` 和 benchmark 索引，架构意见写入其 `REVIEW.md`；向原开发仓库提供独立补丁，不自动合并。

## 21. 参考资料

- [Spatial Memory by Agents, for Agents：本地论文](../references/ICRA___Agentic_Spatial_Memory.pdf)
- [空间记忆最新源码](https://gitlab.mondorobotics.com/BrainholeCenter/spatial_memory_evaluation)
- [Uni-LaViRA 论文](https://arxiv.org/abs/2605.27582)
- [Uni-LaViRA 官方代码](https://github.com/NJU-R-L-Group-Embodied-Lab/uni-lavira-code)，规划审阅版本 `215e7aca072b9b932bcde4d3a28c80434ff39caa`
- [GOAT-Bench](https://github.com/Ram81/goat-bench)
- [HM3D-OVON](https://github.com/naokiyokoyama/ovon)
- [VLN-CE：R2R / RxR](https://github.com/jacobkrantz/VLN-CE)
- [Habitat ObjectNav](https://aihabitat.org/challenge/2023/)
- [Habitat-Sim 安装与运行说明](https://github.com/facebookresearch/habitat-sim)
- [Isaac Sim 5.1 GPU／RTX 兼容要求](https://docs.isaacsim.omniverse.nvidia.com/5.1.0/installation/requirements.html)
- 训练平台 2.3.0 更新公告：用户于本次计划修订提供；包固定 `md-ak==2.3.0`，安装源 `https://mirror.mondorobotics.com/root/public/+simple`。规范名称、同云同地域共用 NAS、fileset beta／cron 与 publish→MR→MIL/SIL 的流程以该公告及实施时实际 2.3.0 schema 为准。
- [EmbodiedBench](https://github.com/EmbodiedBench/EmbodiedBench)
- [百炼多模态 embedding API](https://help.aliyun.com/zh/model-studio/multimodal-embedding-api-reference)
- [公司数据集登记页](https://example.feishu.cn/wiki/WQlHwIfAtirkbakyoz5caVGXnqs)
- [SoarLab 方案文档](https://example.feishu.cn/wiki/XmNdw6RS6ihImmkgCy4cb08FnWh)
- [SoarLab 进度与最终报表](https://example.feishu.cn/wiki/PJlywwEU3iya2YkIDBfcdd4QnXc)


## 2026-09-18 费用与上下文策略更新（不回写已冻结实验）

历史策略（已被18:11角色路由策略替代）：当时外层统一使用 Krill / gpt-6-astra / medium。现行完整角色矩阵见 self-evolution/model-routing.md；代码/科学 Astra high。
本独立 workspace 与 supervisor 对新建/恢复均使用原生压缩阈值180000、工具输出6000，
保留同阶段 SID、CODEX_HOME、72h截止和8GPU/576GPUh上限。历史ultra使用记录保持真实。
09:52UTC同一基线SID已完成Krill原生压缩，首个正常请求输入30454；
压缩本身567337输入/4310输出计入开销，不把上下文下降称为已付费用下降。
证据位于运行根 reports/context-budget-audit.json/.md 与 control/context-budget-policy.md。

已检查的百炼native wire基线/开发请求全部 enable_thinking=false，不能把既有费用归因于开启思考。
未来 low 是新行为：control/future-generation/context-budget-low-v1/ready-profile.json
准备了两模型的官方Chat API字段 enable_thinking=true、reasoning_effort=low，
但未应用/未准入，当前Token Plan/DSH转发尚待独立冻结与实际wire验证。
同instance所有generation含memory仍用该模型，embedding provider/key不变。
分别比较off/low与固定推理下的上下文预算，以同任务/seed/预算的公平成对试验检验；
不通过本维护新增付费探针或GPU作业，不把off重命名为low。

G1最新a4已通过插件组合，随后actor-memory transport失败；a5权限/连接诊断是未部署候选。
先保留stderr并证明实际actor UID连接和native工具可用，再考虑新GPU尝试；
无新诊断原因禁止同样重试。原场景RGB0/Replicator阻塞、formal语义可见性和task-lifecycle
实测producer仍独立未闭合，synthetic测试不算任务成功。原48/228分母不变；
ready Habitat候选比较独立推进。Codex设计，native DSH执行。

## 2026-09-18 现行并行操作约定（覆盖旧操作口径，不回写冻结规格）

[Benchmark并行执行/修复与导航自进化协作经验](../benchmarks/navigation-operations-lessons-20260918.md)
与运行根control/operations-policy.md为每轮操作入口。memory gate仅约束完整native G1 mission；
独立render/sensor/semantic-authoring/lifecycle诊断可并行，不让不可用G1阻塞Habitat evolution。
formal trial仍需真实工具、RGB与合法observation/evaluator，原48/228分母和失败不变。
历史外层medium已被角色路由替代；代码/科学Astra high，分析Terra high，协调Sol medium；Dashboard现行0.0.0.0:8895、无登录/来源限制，
覆盖本文早期CIDR/特定VPN绑定验收口径；不开NAT或外网托管。
现行比喻：“赛博机神指导下的光荣进化”。capture/plan.md与历史trial不修改。
