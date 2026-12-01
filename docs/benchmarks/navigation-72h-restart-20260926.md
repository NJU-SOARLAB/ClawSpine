# 2026-09-26 三天导航进化重启

用户要求先停止旧轮，等待 Dashboard 专项任务部署成功，再修复局部阻塞并开始新轮。新轮已初始化并启动，run 为 `navigation-72h-restart-20260926`，本地目录 `/home/user/develop/ClawSpineEvolution/restart-20260926/navigation`。

开始北京时间 **2026-09-26 04:12:00**，截止 **2026-09-29 04:12:00**；**09-26 16:12:00** 为12小时检查点，不是停止点。无新增Token、费用或累计卡时预算。

## 范围与角色

仅用 `qwen3.8-flash` 作为每个 DSH 实例导航和空间记忆语言模型，指定 Tongyi embedding 独立。外层唯一原生 Codex 负责人使用 Krill / GPT-6 Astra high，同一逻辑任务表、通用worker和事实投影；Hindsight保存有来源工程及DEV研究经验。

| Benchmark | DEV | 固定 selection | 场景 |
|---|---:|---:|---|
| R2R-CE | 24 | 12 | 5q7pvUzZiYa / b8cTxDM8gDG |
| RxR-CE | 24 | 12 | D7N2EKCX4Sj / SN83YJsR3w2 |

共72条独立原始trajectory，reference-route hash也无重复；不是指令改写扩充。R2R selection含6条官方val_seen和6条train来源，RxR selection来自val_seen；本地DEV与selection按场景分开。原始自然语言指令不改。属于 local VLN-CE-like 固定描述性对照，不称官方完整split、独立holdout或G1物理成绩。旧轮19条有效＋1条不可用保持历史，不导入新分数。

GPU目标 **8–16卡** 动态调整，初始GPU类8、max_gpus16、max_workers20，允许CPU研究和发布空间。启动前北京4090普通池空闲4卡，汇总额外64卡属于CI不可用；实际不足8卡仍推进独立任务，不等待凑数。其他站点先查NAS和渲染，不仅修改cluster名称。

每批6条，12个起步模板。单任务wall300秒不改；6条预计执行3120秒，作业执行故障期限3900秒、排队1800秒，避免旧3条超时设置错误取消新批次。

## 有限基础设施修复

1. 发布取消隐式H100回退，绑定 `consumer={cluster:baidu_bj_4090,ssh_host:dev_A800}`。源码包、runtime、发布manifest与真实消费者回读一致；新foundation archive `50f46eca97980d4916e7a908547dfde70f0ce33673cbd9bb771e93e9e00ac763`。309文件、218798294字节实际NAS输入闭包核验通过。
2. 待部署就绪时普通自动owner续接让位；正在发布时消息持久排队，发布后同SID处理。显式stop/cancel保持独立，未来可用或依赖未满足部署不冻住健康任务。没有新增监督层。
3. 事实投影区分有效、已终结、取消和不可用。19/20有效可以同时20/20终结，不改变旧分数；新增重试重新显示pending。
4. 新scope的runtime_revision、bootstrap、发布回执和preflight全部指向同一新包，消除旧v1标签/v3执行混用。保留v3低纹理获取修复，真实接入仍由新run小冒烟验证。

代码在独立source，基于Dashboard实际部署的controller `ffc5bdadafd34929339637dc66780c173430c70ee15d89de7d008d9a829b693c`。新版Dashboard保留独立 `visual-live-20260926` 发布目录，本轮只切RUN_ROOT并合入终态语义；没有重写布局。291项完整Python测试通过，新Dashboard最终429项测试及真实交互验收由专项任务提供；不将测试数当导航改善。

## 全局推进方式

Controller对实验目标负责，不只追最新报错。有一批DEV就可研究和编写通用模块，不等72/72才开始；一个scope受阻，另一个和独立CPU研究继续。修复应得到新版本与真实执行证据；重复同因无新信息时换诊断路径，确实不可用则准确结束并继续可行工作。模块需源码、入口、加载与调用，论文需来源及预测/反例，不能只增加prompt文字。

当前轮不增加审批链、记忆主管或第二个任务表。发布前完成必要交接后结束turn，避免占着排空窗口做无关整理。主对话线程低频观察；被测机器人由DSH自主执行，不泄漏隐藏goal/reference，不改运行中的冻结trial或历史成绩。

Hindsight共享旧工程/研究bank，但新用量从旧调用全部终结且已结账的journal offset39408开始独立归属。报告和备份均指向新run，4小时报告、12小时备份，首个新备份已生成。

- [飞书运行报告](https://example.feishu.cn/docx/Q3yLdmPlKoRouixjfO2cT4TUnIb)
- [当前方案](https://example.feishu.cn/wiki/ZFxwwQ2Oxi8Dy8kAWfDc536znWh)
- [Dashboard](http://198.51.100.76:8895)

启动时仅确认新负责人会话已运行、Dashboard绑定新run、初始0/72、记忆服务与计量可用。冒烟和导航基线结果随后按任务事实更新；此时不宣称导航提高。
