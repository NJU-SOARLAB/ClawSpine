# 统一启动入口与干净运行（2026-09-29）

本机从主仓库执行一行：

```sh
./scripts/evolution start --fresh
```

普通 `./scripts/evolution start` 继续当前运行并确保配套服务启动；
`./scripts/evolution doctor` 只检查实际绑定，不调用模型。
`start --fresh --prepare-only` 建立独立验证目录，不切换服务、不调用模型、不提交 GPU。
`--name` 可指定新目录名；不提供时生成唯一名称。`--deadline` 是可选的新运行截止，
不复制旧截止，也不自行设置消费上限。

## 唯一入口的范围

`~/.config/clawspine/system.toml` 指定当前 run ID、运行目录、完整开发源码、
Dashboard 发布目录、解释器和端口。模型角色、密钥优先级与计费继续由它引用的
`ai-routes.toml` 管理；system.toml 不存密钥。

`[binaries].codex` 指定服务实际使用的 Codex CLI 绝对路径。统一入口通过
`CLAWSPINE_CODEX_BINARY` 传给 Controller、研究、实施、救场和对话 worker，
不再由 Node 安装目录的 PATH 顺序决定 CLI 版本。`doctor` 同时检查相关进程绑定。
升级该稳定入口后核对 `codex --version` 和服务实际执行；详见
[9 月 30 日实测修复](codex-recovery-20260930.md)。

九个运行相关服务统一执行 `scripts/evolution --config ... serve ROLE`：
Controller、对话接口、两个 Dashboard、页面巡检、Controller 心跳、视频回放、
记忆费用采集及备份。Controller、heartbeat、回放和巡检使用当前运行中
`evolution.json.controller_command.cwd` 的发布版本。模型检查由同一 Controller
任务队列调度，继承当前运行目录，不另建一个检测服务。

原 systemd 多层覆盖文件先完整归档到 `~/.config/clawspine/unit-history/`，再生成
单层服务定义。所有服务不再各自保存实验路径。每次服务启动都核对 run ID、
数据库、Controller 源码归属、Dashboard 构建、输出目录和费用归属。
每半小时心跳同时检查已安装入口和运行进程，保存 `reports/system-health.json`；
异常及恢复只在状态变化时通知原负责人，不因辅助服务异常关闭负责人心跳。

共享 PostgreSQL、Hindsight、记忆网关和 AIG 的安装及持久数据不是实验状态。
它们在配置中列为共享服务；历史页面另列为 archive，不改成当前数据源。
冻结机器人运行时、数据集及集群工具的旧日期路径可以作为明确只读依赖保留。

## 干净运行如何建立

从显式模板和完整主仓库创建新的 source、navigation、SQLite、Controller 身份、
发布版本、日志、检测记录和 Dashboard；登记唯一共享 B0 算法，覆盖 R2R-CE/RxR-CE。
新库不复制 tasks、attempts、evaluations、usage、会话、冒烟通过记录或候选搜索历史。
本轮重新执行资源预检和原生冒烟，之后才进行基线。基线与方案研究可按已有依赖并行。

长期记忆创建新的 bank 名称和本地状态目录。旧调用结算后才转移费用归属，新范围
从当前 journal 字节位置开始，不把历史费用归给新实验。旧数据库和所有原记录保留。

旧运行仍 active、仍有运行任务、远端释放不明或记忆操作未结束时，`--fresh`
明确报错，不自动杀作业。新目录存在时拒绝覆盖。构建失败保留失败准备目录，
不切换 active 指针、不启动新模型。现在的运行不因安装启动入口而重启。

本机模板：`~/.config/clawspine/templates/unified-navigation/`，含
`evolution.template.json`、B0 源码、预检支持文件及可选 `memory.template.json`。
变量为 `@RUN_ID@`、`@BASE_DIR@`、`@RUN_ROOT@`、`@SOURCE_ROOT@`、
`@REMOTE_RUN_ROOT@`、`@AI_ROUTES_FILE@`。worker 的 `{attempt_id}` 等变量保留。
只读数据/冻结 runtime 可共享；动态输出必须由新变量产生。模板没有旧截止和旧 session。
站点配置示例见 `tools/self_evolution/examples/system.example.toml`。

## 本次查出的实际问题

- 回放定时服务仍写入 9 月 25 日 qwen-modules 目录，已统一绑定到当前运行。
- 两个旧 Controller 服务仍 enabled，另有旧报告 timer 仍 enabled，已禁用；没有发送报告。
- Dashboard 和巡检积累大量以 z 排序的覆盖文件，部署容易漏改，已归档并替换。
- 当前实验 source 副本缺少三个 UI 文件，无法独立构建。现有发布成品没有缺失，
  新运行改为从完整主仓库捕获，并在启动前真实构建。
- 当前 Controller、Dashboard 与记忆费用采集原本指向本轮；冻结数据、runtime 和
  持久记忆服务的旧日期路径属于有意共享，不混为残留实验状态。

## 验证

定向 CPU 测试覆盖错误 run ID、旧探针目录、跨运行发布版本、费用归属、
覆盖文件归档、动态版本读取、活跃运行/未释放远端阻止替换、prepare-only 不激活，
以及巡检状态变化去重、记忆归属失败回滚。与现有 heartbeat 测试一起通过 19 项。

真实主仓库完整捕获、发布和 UI 构建已通过；独立准备目录验证：0 任务、0 测量、
0 用量、0 冒烟通过记录、空 Codex SID、1 个 B0/2 个 benchmark 绑定、独立 memory banks。
没有为验证启动新的付费 Codex 或 GPU。旧 Controller 进程保留，入口更新在其下次启动生效。
当前运行的配套服务已实切统一入口，两个 Dashboard API 与实际目录绑定再检查。
