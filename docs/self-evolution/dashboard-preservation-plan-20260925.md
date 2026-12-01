# 2026-09-25：Dashboard保留、GPT-6检测与Codex会话接入规划

状态：**停止旧实验后形成的方案，待用户审阅，不开始正式代码开发。**
2026-09-26范围收敛：保留Dashboard现有对话UI，直接连接Codex原生会话；
cc-connect、HAPI和额外消息平台桥接不纳入本次实施。
与[2026-09-25自进化方案](../dev_plan/self_evolution_2026_09_25.md)共同使用。
本页补充当前断点、开源复用选择及可验收接线，不替换现有Dashboard。

## 1. 旧实验已停止，观察界面继续保留

2026-09-25 23:54用户要求停止旧方案后，旧轮次状态已写为`stopped`，没有ready、
running或waiting_external实验任务，待确认释放项为0。42个已记录云作业均为终态
（22个SUCCEEDED、20个FAILED），末尾57688/57689通过md-ai-kit再次确认FAILED。
这不把scheduler成功等同导航成功；历史任务、评分、失败及费用完整保留。

自动进化观察timer和旧轮次报告timer已停用，过时的另一轮conversation-only服务
已停止。当前后台仅保留显式手动对话/检测入口，模式`conversation_only`，不会继续
进化；开机自动启动旧轮次的service也已disable。Dashboard及历史站点保持运行。
停止回调已发布终止事实到原飞书报告，revision18；没有发布新方案或启动新实验。

证据：[停止与当前接口审计JSON](dashboard-preservation-audit-20260925.json)。
本轮没有付费模型检测、发送对话或外部消息，也没有修改产品代码。

## 2. 当前功能断在哪里

本次核查源码、配置、数据库和只读HTTP，未把历史验收冒充当前验收。浏览器工具
在初始化时连接失败，本次没有新的12页视觉/交互验收；下面结论只对应已核实的层。

| 功能 | 当前事实 | 结论 |
|---|---|---|
| Dashboard服务 | `/api/health`正常，仍为8895、0.0.0.0、无登录 | Web服务活着不能证明页面全部接通 |
| GPT-6检测UI与代码 | `integrity-pane`、ModelTrace、AIG adapter及手动检查脚本仍在 | 不是整套源码被删除，实际检测链没在本轮建立 |
| 本轮检测事实 | `routes_configured=0`；integrity任务0；无probe表、无`integrity-current.json` | 未执行过当前轮次检测，不能显示已验证 |
| AIG | sidecar在127.0.0.1:8000运行，OpenAPI可读；当前投影`aig.enabled=false` | 后端进程存在，但当前轮次展示/任务未绑定 |
| 当前Krill配置 | 复用现有route discovery只读验证成功，得到Astra/Responses和凭据引用 | 不能把无路由解释为“用户没有key”；应接通实际绑定，凭据不进页面 |
| Codex对话 | 服务connected，但`thread_id=null`、消息0；本轮conversation任务0 | 没有主controller持续会话可展示；不能只凭connected称聊天完成 |
| 工程会话记录 | 29个原生CLI session记录可查询 | 它们是不同工作项历史，不是一个连续的实验controller |

现有手动检测在第一次运行时才解析profile并建立epoch，页面未运行时回退到
UNKNOWN投影。需要把“路由已配置”“服务可用”“检测已执行”“结论有效”分别展示。
现有聊天也是首条消息新建conversation session，和proposal/repair session分离；
这不满足“和正在统筹实验的Codex对话”的要求。应修正确的会话绑定，而非伪造历史。

## 3. Dashboard保留原则

保留现有12页、字段语义、操作和布局：总览/分阶段进度、监督对话、DEV对照、指标、
Token、模型完整性、费用、谱系、资源、Demo、CLI记录、报告同步。新增功能在现有
入口中补齐，不引入另一套聊天或管理界面。

保护的基线是用户已接受的功能，当前无SID/无检测事实等单列为待修缺陷；现状截图
仅约束布局意外变化，不能把坏功能冻结成通过条件。详见
[2026-09-26方案审计](plan-self-audit-20260926.md)。

后台迁移只换接线和兼容投影。判断完成要看用户操作是否真的生效、数据是否对应
正确run/session/版本；HTTP200、按钮存在和历史截图都不足够。
首页标题仍为“赛博机神指导下的光荣进化”。私网无登录/0.0.0.0约定保持，不启用
公网relay或外部托管聊天站点。内部凭据由服务端处理，不向用户增加登录步骤。

## 4. 对话：现有UI直接连接同一个Codex Controller

```mermaid
flowchart TB
    D[保留现有Dashboard对话区] <--> B[现有后端的薄会话适配\n消息ID、重连、状态映射]
    B <--> C[同一个Codex Controller\n明确native thread ID]
    C <-->|派工和工具| W[实验/工程worker]
    C <--> M[Hindsight经验]
    C --> F[会话事件、版本、用量事实]
    F --> D
```

**聊天与实验事件进入当前负责人绑定的同一native thread，只有一个执行owner。**保留现有React对话
组件和HTTP入口，后端将消息交给实际实验controller，不再创建独立conversation
模型循环。任务表记录交互事实；会话历史、工具运行和上下文由Codex原生机制管理。

近期先实现发送、回复、明确排队、历史读取、重连和中断回复。使用明确SID续接，
不会因闲置、页面刷新或切换标签创建新session；运行中追加输入只在原生能力已经
接通且收到确认时显示为steer，否则明确排队。无需为当前需求增加IM平台或新服务。

controller_id保持责任连续。阶段、损坏恢复或评价隔离确需新SID时，显式登记原因、
前序SID和交接，页面可查看连续历史；不要求一周内绝不能合法换会话。普通刷新和
重连仍不许另起session，测试同时覆盖这两类不同情形。

已有exec/resume路线可先提供同会话排队交互；若需要运行中steer和完整事件流，则
在同一适配位置使用Codex原生App Server，不改变页面，不并行启动第二个会话owner。
协议能力见[Codex App Server](https://learn.chatgpt.com/docs/app-server)。
无论采用哪个原生接口，都实际验证Krill模型/provider、credential helper、权限、
cwd与reasoning保持一致，不静默切换账号或默认模型。

cc-connect/HAPI此前已做资料调研，版本保留在审计记录中；按用户最新决定，本轮
不安装、不集成、不为其适配profile，也不把选型验证作为聊天恢复的前置任务。

### 对话验收与停止语义

- 看得见真实controller SID、provider、model、effort、连接和执行状态；从空白页
  到首条消息不能新建一个和实验无关的agent。
- 两条消息、断线重连、进程重启仍恢复同一SID；旧操作结果不重复执行。
- 运行中消息明确区分“排队”和“已steer”；不支持steer时如实排队，不能假称已送入。
- 分开“中断回复”“停止某worker”“停止整轮实验”；聊天停止不默杀云作业，实验
  停止则停止新派发并确认已归属云作业释放。
- 展示公开回复、工具输入/回执、文件变更和worker链接，不泄露凭据或隐藏推理。
- 停轮后页面仍可查看历史/接收显式指令；任何普通聊天都不能自动重开旧benchmark。

## 5. GPT-6降智检测：复用检测器，补齐真实接线

这个页面必须保留完整入口、历史、当前路由、检测状态、证据和费用，不能只有
“UNKNOWN”的空壳。沿用当前ModelTrace与AIG适配器，避免重新实现指纹算法。

| 层次 | 复用/实现 | 能说明什么与不能说明什么 |
|---|---|---|
| 路由与调用来源 | 原生Codex有效配置、endpoint/protocol/profile、凭据标识及模型/effort实际回执 | 检查走了哪条路线；model字符串不证明实际权重 |
| 模型归因 | 已vendored ModelTrace算法与明确版本指纹库 | 候选库内相似性/归因；不是真实性概率或智力分数 |
| 服务完整性 | 现有Tencent AIG API Checker适配器 | 流、上下文/输出等该算法实际覆盖的异常；Quick没测的项目保持未测 |
| 能力回归 | 独立于VLN答案的少量固定编码/推理/工具用例及跨时间重复 | 对相同条件下能力变化给经验信号；不做单次“绝对未降智”结论 |

恢复目标同时包括前三类接线、参考库覆盖展示和少量能力canary入口；未运行或参考
条件不匹配时明确显示inconclusive，不用归因PASS代替能力正常。能力canary按需执行，
不阻塞导航、不在每次UI检查时付费，也不扩张成新的大型测评前置。当前AIG进程已存在；ModelTrace本地固定版为
`3f0dd2f4b451ad424f3b165a108a468efe4d4d81`，不因上游更新就直接替换评分库。
记录每次algorithm/bank hash/profile/protocol/effort/version，换版本后另建可比范围。

来源：[ModelTrace](https://github.com/xqy2006/ModelTrace)、
[Tencent AI-Infra-Guard](https://github.com/Tencent/AI-Infra-Guard)。
ModelTrace作者说明其输出为闭集归因，未收录模型仍可能被归到已有候选，且系统提示
会影响指纹。不能把降低reasoning effort的配置变化误判为provider换模型。

### API路径检测和实际Codex路径检测分开展示

上一轮provider探针显示Krill Responses与Chat Completions的usage存在差异。因此
检测要绑定controller真实使用的Responses路径，不能用另一条聊天路径的通过结果
证明当前session没有异常。直接API检查只能证明这条API路径的样例行为。

若要检查Codex上下文本身，可评估ModelTrace现有Codex插件的隔离fork检测方式，
但必须区分fork样例与原turn，并避免共享凭据/工具副作用。当前上游插件默认带按
工具次数触发、异常暂停/拦截行为，不能无审阅安装后把它变成新准入卡点。
优先复用检测输出和指纹方法；默认不接入其自动暂停业务的hook。
参考[ModelTrace Guard说明](https://github.com/xqy2006/ModelTrace/blob/main/codex-plugin/modeltrace-guard/README.md)。

### 触发、回执与费用

1. 绑定controller路线时做不调用模型的配置发现，显示是否可检测及准确失败原因。
2. 手动Quick/Full是明确操作；运行配置若启用route变化/真实异常触发，复用同一
   普通检测任务，每个事件去重。活跃长期轮次可选择低频真实探针，频率及费用可见。
3. **Dashboard每2分钟/15分钟健康回归不能触发付费模型检测。**检测任务不因刷新
   页面、过期展示或memory读取而自动重跑；模型探针计费单列。
4. 任务状态给出queued/running/completed/failed/cancelled/inconclusive及stage。
   检测无结果、工具中断、缺参考模型均不能变成PASS；重试保留首错。
5. Token粗估偏差显示为计量异常，不直接称降智。生成长度、context长度、reasoning、
   缓存和工具路径不同先排除混杂。多次异常呈现证据供controller调查，不自动改旧成绩。

“检测证据不完整”的显示应是字段清晰的事实，不是长期堆积无意义红色告警。只有
实际路由不可用、明确服务故障或需要人提供资源时才突出外部行动。完整性界面要
保留历史检测，不以旧run通过给新route或新session涂绿。

## 6. 程序化检测与Codex优化配合

沿用主方案的API/浏览器/fixture/视觉回归。增加两条长期不可丢失的端到端契约：

| 契约 | 免费自动测试 | 有副作用的实际接入验证 |
|---|---|---|
| 对话连接的是实验负责人 | 模拟Codex原生会话事件验证SID、消息去重、重连、排队/steer、interrupt、provider保持 | 隔离实验controller发两条短消息并重连确认同SID，不操作真实机器人 |
| GPT-6检测链完整 | 本地fixture验证route发现、enqueue、结果更新、证据、费用及失败空态；AIG服务能力只读检查 | 一次明确Quick检查，核验原生请求与结果；不是每次CI都调模型 |

可复用现有Playwright、Node测试和原页面组件。固定fixture测试无网络/无真实key；
只读线上巡检不提交POST。展示发布包绑定UI、展示API和投影适配版本；确认该版本
引入回归时回滚这组组件，原始事实库不回退、GPU任务不重启，暂时网络错误不触发
盲目回滚。工程事件送给同一Codex修复。修改检测规则保留能重现旧缺陷的测试。
Codex可以优化性能与交互，但必须维持12页能力及实际连接；不擅自整体重设计。

## 7. 实施顺序与本次边界

先让用户审阅本方案。进入实施后顺序为：

1. 保存当前UI/API/12页能力基线，补齐固定fixture，不改布局。
2. 在隔离环境将现有对话UI/接口接到Codex原生会话，验证同SID、Krill、排队、中断与重连。
3. 将聊天和实验事件绑定同一owner；原有CLI历史入口保留，不另起聊天模型或消息桥。
4. 复用现有ModelTrace/AIG，接当前route和检测任务事实，恢复完整历史及费用展示。
5. 程序回归与明确接入测试后独立发布；最小Hindsight接入可并行，记忆降级不阻塞
   已可运行的实验。新一轮仍按用户授权启动，不能自行恢复旧轮次。

本次已完成停止、只读现状核查、cc-connect源码与HAPI/官方协议调研、方案更新。
**没有安装cc-connect，没有升级HAPI，没有启用ModelTrace插件、付费探针、飞书聊天
机器人或新实验，也没有开发/部署Dashboard修复。**“可复用”是方案判断，仍待实际
同会话、相同provider和故障恢复验收，不能当已恢复功能。
