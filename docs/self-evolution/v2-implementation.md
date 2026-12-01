# 自进化 v2：已实施的简化与验证

2026-09-21。按用户要求，把外层多套Codex编排改为一个controller、一张任务表、一个可复用worker、一套事实投影；融入HGM的候选家族搜索，而非复制其整套编码benchmark基础设施。新源位于 `tools/self_evolution/`，本地主干工作区，保留其他未提交开发。

## 实际改动

| 旧问题 | 已实施 |
|---|---|
| continuation/operations/research/benchmark各自控制下一步 | 一个SQLite tasks队列；attempts/evaluations/usage是事实，不可独立派单 |
| 普通故障要额外review/handoff才继续 | 同task有界重试；具体机器错误生成一次工程repair；外部依赖只阻塞受影响任务 |
| 全局blocked遮蔽可运行工作 | 遍历可领取任务；独立scope轮转；依赖不满足不占用健康任务的调度位置 |
| DEV循环之后忘记完整selection | 固定selection作为同一worker普通任务自动入队，完整同条件pair才计算差值 |
| 当前最高分被当成最值得扩展 | HGM own/clade Beta采样分开评估/扩展；低分家族保留；invalid/holdout不参与搜索 |
| 每题重新提交/初始化 | batch prepare/serve一次、多个独立episode、close一次；服务和episode共用Execution |
| aN目录复制Python并字符串打补丁 | JSON JobSpec和固定worker；参数替换只用于路径/argv，不改执行源码 |
| 提交响应丢失后可能重提 | submit意图与jobID持久化；重启attach；未知副作用等待明确reconcile而非盲重投 |
| 取消响应被当作远端释放 | md-ak stop后detail确认；确认不了保留占用、jobID与明确外部动作 |
| leader退出子进程还活 | 进程组清理+父死pipe；已测SIGKILL父进程后嵌套执行器回收 |
| 很多回执但首错丢了 | outcome/first_error/exit/signal/elapsed/有限日志尾部，与实际评分和release分别保存 |
| 费用随着评价校验失败丢失 | 独立校验usage/GPU计量；恢复坏结果也沿用同一收集路径 |
| 常驻大上下文、无变化付费巡检 | 工作项session、Krill角色路由、60k compaction/3k工具输出；闲置tick不调用模型/不重写投影 |
| 旧看板继续扫描/发模型请求 | v2只读唯一投影；历史run默认archive-only，不加载旧Collector/IntegrityScheduler/oversight |
| 多份计划/报告各说各话 | 同一project.py生成JSON和Markdown，飞书脚本只转发该快照，默认4h且去重 |

保留少数有实际用途的边界：固定评价任务和分母；source/model/episode一致；不给actor私有答案；独立停止和真实资源释放；预算预留；首错与失败历史。去掉的是重复审核流程，不能把科学有效性也删掉。

## HGM落地

详见 [HGM设计](hgm-design.md) 及 [用户提供论文](../references/HGM-2510.21614v3.pdf)。论文§3.3的重点是自身表现与后代家族潜力不相同，并把扩展和评测分开。实现用纯函数选择下一普通任务，没有新增“家族管理agent”。

使用 `Beta(1+s,1+f)`：评估按own，扩展按clade；有效DEV样本 `N**alpha >= m` 控制候选增长。不同模型/环境/条件的scope隔离；失败分支仍可被探索，不把短期低分自动当作没有价值。最终对照与晋级不采用随机抽样值，封存集不参与搜索。

与论文的差别明确：本系统外层Codex修改被测DSH套件，不是让内层DSH自行重写外层评价系统；机器人错误和成本不满足论文全部假设；未声称理论最优或VLN涨分。采用固定tau=1，不照搬原repo伪样本、所有脚本和Docker工作流。

## 已部署的旧服务收尾

原 `0.0.0.0:8895` Dashboard 已改指主仓库 `tools/self-evolution-dashboard/src/server.mjs`，保留历史RUN_ROOT，强制 `SELF_EVOLUTION_ARCHIVE_ONLY=1`。无需登录、无来源限制；历史结果/视频/费用快照继续可读。监督对话仅保留最后的公开快照，不接受派单。

旧oversight、AIG检查器、supervisor以及本轮watchdog/report/media/final timers已停用；没有删除原试验或重新评分。迁移前服务文件和公开快照备份在 `ClawSpineConsolidation/20260921/self-evolution-migration/`。新v2并未自动开始付费轮次；新run显式init/run。

## 验证

本次实测分为三层，不混称导航成功：

1. Python合同与集成测试：真实本地子进程、SIGKILL/超时/重启、SQLite去重和资源限制、坏结果保费用、HGM策略、固定selection比较、飞书mock；集群使用fake md-ak executable，未提交GPU。
2. 原生适配器fixture：CPU HTTP服务只启动一次，两个episode同PID/endpoint但session/memory隔离；关闭后端点不可访问。actor伪造分数无效，外层evaluator负责独立结果。
3. 整个controller demo：两个明确synthetic模型scope、18 tasks、4 candidates，自动DEV/扩展/固定selection，所有配对完整；0真实模型/GPU调用。最终保留SR=0的合成结果，未用它冒充导航能力。

Dashboard fixture/实际服务入口测试确认v2与归档模式均不载入付费模块、不写run；窄屏和桌面页面、候选详情/过滤亦核验。配对未完整时，即使误传非null差值，UI也显示未测。精确测试数量与执行记录见 [validation JSON](v2-validation.json)。

## 仍需实际环境验证的边界

下一次授权的GPU运行需要填入真实native DSH driver、独立evaluator、可用场景/镜像/NAS路径；从同一worker完成小批smoke后再扩展。此轮没有谎称新executor已经在H100/G1/Sonic上完成导航，也不借旧A60回执证明新部署。

GPU小时在未知时保留预留；token是调用边界软限，最后一个在途请求可能超量，native驱动还需自身请求预算。远端stop无法确认时明确不释放占用。以上是执行与计量事实，均不需要新的审核角色。

下一步施工和实际运行使用 [运行手册](../../tools/self_evolution/README.md)，不再读取旧72h长HANDOFF或恢复旧多队列。
