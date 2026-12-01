# Navigation 72h 源码与证据归档

本轮于北京时间 2026-09-21 02:30 结束。科学结论是 **inconclusive**，未完成完整双模型导航比较；源文件归仓不表示候选晋级。

详细结论、旧/新结构图与删减方案见 [全面复盘](../../docs/retrospectives/navigation-72h-20260921/README.md)。

| 内容 | 位置 | 状态 |
|---|---|---|
| 主库、G1、launcher 的实验增量 | 原有 `packages/`、`scripts/`、`playground/` | 合入本地主干工作区，保留已有修改 |
| 导航初始 driver、提示词、memory 适配器 | `playground/benchmark/navigation/` | 版本化源码；旧 driver 仍有本轮模式/日期限制，不是下轮直接启动器 |
| A60 实际验收源 | `runtime-snapshots/a60-accepted-input-chain/` | 74 文件；输入链路的限定验收，不是导航提升 |
| g007 最终源与 SDK overlay | `runtime-snapshots/g007-unpromoted/`、`g007-sdk-overlay/` | 未晋级；与 control/candidate 提示词分别保留 |
| 旧控制面源码、schema 和测试 | `legacy-control/` | 历史参考，不安装、不自动启动 |
| 所有已发现公共 control 源码版本及 17 个 `/tmp` 脚本 | `source-archive.tar.gz`、`source-index.json` | 内容去重；每个原路径可还原，原失败记录不删除 |
| 终局报告及 A60 证据 | `evidence/` | 原样保存；内部引用仍指历史 run，不改旧 hash |
| Dashboard | `tools/self-evolution-dashboard/` | 独立包；显式 `RUN_ROOT`，默认纯 fixture 测试 |
| 空间记忆上游 | `consolidation-manifest.json` | 上游未修改；保留 commit 和实际使用的 r54 seed，不复制整个第三方仓库 |

原 run：`/home/user/develop/ClawSpineVLN72h/navigation-20260917T183002Z`。原始媒体、依赖环境、模型权重、数据、私有观测/封存题、凭据、SQLite、会话全文留在原位置，不进入 Git。它们不是被清理掉了，也没有把源码归档说成可独立重放整个实验。

## 读取历史源

```sh
python3 experiments/navigation-72h-20260917/read_source.py control/habitat/prepare_future_pair.py
python3 experiments/navigation-72h-20260917/read_source.py external/tmp/benchmark_continuation_patch.py
```

脚本只输出选定文件，不运行代码。`source-index.json` 将原路径映射到压缩包中 `objects/<sha256>`；重复脚本只存一份。历史配置可能包含本机路径，不应直接恢复成日常入口。

## 为什么 A60 没有直接覆盖导航目录

本次实际试过按文件叠加 A60，已有测试出现 3 个 Node、18 个 Python 合同错误：旧测试的传感器 fixture、反馈字段与新 acquisition/cancellation/compaction 接口不一致。该混合已撤销。保留精确整体版本比造出未经端到端验证的“最新合集”更可靠。下一次施工从 A60 整体提取模块，并统一实际 executor 后再验收；见 `a60-integration.json`。

迁移原始输入清单见 `consolidation-manifest.json`；归仓后的少量可移植性修改另记在复盘与 validation 文件中。初始源 hash 与归仓后修改不能混称为同一已测版本。
