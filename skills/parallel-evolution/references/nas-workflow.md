# 开发机 ↔ 集群 NAS：文件流就是实验骨架

## 站点起点与验证边界

本 session 实际使用系统 SSH alias **`dev_A800`** 作为百度北京开发机入口。
已完成作业 49765/49793 的基础文件及结果都位于：

```text
/data/nas_ray/home/user/develop/ClawSpineCluster
```

这是 **2026-09-15 的已验证站点事实，不是所有机器的固定路径**。北京开发机
记录的 GPFS 源为 `mt-tutz0R-pfs-haZOBP`；不能仅凭路径同名认定另一地域 NAS
与它相通。开发机可见不代表 GPU worker 可见；已有同站点 worker 证据可复用，
换站点/挂载时应由目标消费者读取同一清单再确认。设备号跨主机也不要求相等。

换站点首次检查可用一个小的唯一 canary：开发机写入新 namespace，目标 worker
读取其内容/hash，再将带 worker identity 的 receipt 写回同一 NAS；开发机不做
额外 scp，直接读到回执，才形成这次双向共享可见性的证据。仅两端 `ls`，或两个
独立副本 hash 相同，都不能独自证明它们共享挂载。保留回执，不每轮重复探测。

本机没有挂载该 NAS 时，只需通过开发机传入一次。开发机到 GPU worker 的数据
路径是共享文件系统，**不是再从本机逐 worker SSH 上传**。结果亦由开发机直接
读取同一 NAS，按需下载精简报告/演示，而非反复下载整套缓存。

## 多集群候选与 NAS 边界（2026-09-25）

在无影/本地运行 `md_ai_kit --version`、`md_ai_kit clusters` 获取当前集群名；
开发机只管理数据。2.3.0使用“云服务商_地域_卡型”命名。当天查询见
`baidu_bj_a800`、`baidu_bj_4090`、`baidu_bj_rtx6000`、`baidu_bd_a800`、
`huoshan_bj_a800`、`huoshan_bj_4090`、`aliyun_sh_h100`；这是发现记录，不是白名单，
后续使用查询返回的名称。用户有PRO6000等备选资源，不能把`rtx6000`名称自动
等同于某代PRO6000；结合平台型号和已分配worker的`nvidia-smi`确认。

对可行候选简记：集群/实际卡型、普通池容量及观测时间、对应数据开发机、
NAS源/目标路径、任务所需资产是否齐全、镜像/渲染兼容性、待传字节与预计时间。
未知项保留未知；不为每个状态检查重复全量验证。

- **同NAS候选优先检查**：2.3.0平台说明同服务商+地域共用NAS，可作为发现线索，
  仍核对当前挂载与既有worker回执。地域同名但服务商不同、跨地域或相同绝对
  路径，都不是互通证据。已验证共享的数据无需复制。
- **不同/未知NAS也可作为候选**：先通过对应开发机确认目标已有资产，只同步
  本轮需要的场景、split、权重、代码和runtime依赖闭包（含外部symlink目标）。
  记录源→目标路径、manifest和断点续传状态，复制到新版本目录，目标核对后发布。
  用迁移耗时、渲染兼容性和预计排队共同选卡，不必全量迁移HM3D才开始小轮次。
- **消费者确认**：复用同配置的有效挂载证据；新消费端在首个已授权worker启动
  中读取清单/最小canary并写回回执，同时检查RGB与模型接口。数据副本一致与
  双向共享可见性分别记录，不为每个trial另开GPU探测作业。
- **缺卡后的推进**：在已授权时长/并发内准备其他可行集群，让不依赖故障的任务
  继续；原attempt和失败保留，切换硬件/站点写入新attempt条件。先确认旧job终态
  再回收它的并发槽，不能换名盲目重提或把跨卡结果无条件合并。

这些检查由现有controller/worker的启动和异常处理承担，不增加独立人工审核。
记录方法不授权新的GPU实验、扩时或跨站全量复制。

## 文件如何摆放

| 数据 | 建议位置/写入方 | 消费方式 |
| --- | --- | --- |
| 精确 Git 版本、Git bundles、构建来源 | `mirrors/<version>/`、`releases/<generation>/foundation/ClawSpine`；开发机准备 | 只读基础；worker 各自完整 checkout |
| Arena/Lab 源、辅助 Python 包、公开 scene/cache seed | `runtime/<fingerprint>/`；开发机准备 | 尽量共享只读；需要写的部分拷至实例私有 scratch |
| 各 worker 可演进源码 | `workers/<generation>/rank-N/ClawSpine`；每 worker 独写 | 不能指向别的 worker 或 foundation 的可写源码 |
| batch/release/场景配置/外层评价输入 | `releases/<generation>/`；外层写入后冻结 | agent 只得到公开目标与允许观测，不直接注入私有答案 |
| 轨迹、模块、测量和终态 | `releases/<generation>/results/<trial-id>/`；对应 worker 独写 | 开发机原地汇总；完整后再 seal/导出精选 payload |
| 待复用候选 | `candidates/<candidate-id>/`；外层在轮后整理 | 源码+依赖+父代/结果引用；下一 generation 显式选择 |

目录名可调整；**只读基础、单写者产物、独立可写实例和终态标记**比命名重要。
不要把整个实验 root 作为同步覆盖目标。原始 DSH 凭据、actor/admin token 和
provider store 不在候选/资产 payload 中；专用 provider key 文件另放私有目录，
只在启动 DSH 的边界传入。NAS 隔离是当前可信研究约定，不是同 UID 沙盒。

## 传入基础文件：复用已经走通的路线

1. 在开发机用 `findmnt -T <目标目录>`、`df -h` 核对挂载和余量，再为新版本建立
   目录。对目标 worker 做同样的读取检查；已有同站点近期证据可先复用，在首个
   已分配 worker 启动时确认，不必为一个文件探测单独长期占 GPU。
2. GitHub 可访问时 clone 精确提交。否则先把**指定版本**的 ClawSpine Git bundle
   经 SSH/rsync 交给开发机，建立版本化 NAS bare mirror；保持原始 Git SHA，不换
   不明分支。旧 Playground 独立仓库的历史 refs 不属于统一仓库，**不要
   bundle/push `--all` 或 mirror 进去**，其中可能有未迁移的历史凭据。
3. 当前标准是包含 `playground/` 的单一 ClawSpine 仓库。离线镜像只需检出一个
   精确提交：

```bash
# 在已经验证挂载的开发机上；这些变量由本轮确定，不是可原样照抄的站点配置。
# EVO_MAIN_MIRROR 指向精确版本的 NAS bare repo。
# EVO_WORKER 指向新的独立 worker 目录；EVO_MAIN_SHA 是完整提交 ID。
git clone --no-hardlinks "$EVO_MAIN_MIRROR" "$EVO_WORKER/ClawSpine"
git -C "$EVO_WORKER/ClawSpine" checkout --detach "$EVO_MAIN_SHA"
```

4. Git LFS bytes也必须到位。先确保 mirror 的 LFS 对象完整；不能把 pointer 当
   权重。在目标 checkout 用 `git lfs fsck` 确认并检查需要的文件已 hydrate。
   离线 NAS Git mirror 的 LFS 服务不自动存在：本 session 是显式传入所需 LFS
   objects，再复用缓存/checkout；必要时单独准备权重 payload。
5. 依赖按锁文件安装、构建。可复用同环境验证过的构建输出；搬运带绝对 symlink
   的 node_modules 时尤其要确认插件链接仍指向**当前 worker**的代码。不能仅
   copy 一个目录就宣称所有运行时依赖已可用。

模型调用和机器人帧/控制走原生网络/本机接口，不走 NAS 文件轮询。NAS 负责
大基础文件、实验输入、必要的持久证据；大量临时 shader 文件留 node-local scratch。

## payload 交接：可选的小工具

对**静止的、选定的** payload 使用仓库标准库工具；它不依赖 Node、调度平台、
全局 skill，也不读取 SSH/provider 配置。清单放在 payload 外，最后原子发布：

```bash
# 生产者：文件已拷完、无进程继续改写 payload；清单文件必须是新路径。
python3 scripts/cluster/nas_handoff.py seal "$EVO_PAYLOAD" "$EVO_MANIFEST"

# 消费者：在 GPU worker 上以该 worker 看见的 NAS 路径执行同一命令。
python3 scripts/cluster/nas_handoff.py verify "$EVO_PAYLOAD" "$EVO_MANIFEST"
```

两份 stdout receipt 留在 release 旁，包含 observer、manifest hash、文件数/字节数。
验证可以针对共享挂载的同一个 payload，**无需复制第二份**；若因换区域必须复制，
相同清单也可验证目标副本。只对新版本/新消费端验证一次，不每个控制周期全量 hash。
已成功验证且未变化的大基础文件不必每次 trial 重传/重算。

2026-09-23 北京 4090 迁移实测：`native-a3/{node,runtime.tgz,overlay.tgz}`
是指向 `../native-a2/` 的链接。只打包链接并核对链接文本，会留下断链，导致
原生 smoke 在 actor 启动前失败（作业 56022 / 56023）。迁移清单须同时包含
消费者实际读取的链接目标，校验目标 bytes/hash；不要把目录存在或链接文本
一致当作闭包完成。此次修复保留链接和既有 foundation，补齐原始目标文件；
跨站全量 readback 只执行一次，不加入每个作业的全树扫描。记录位于
`/home/user/develop/ClawSpineRepair4090_20260923/bootstrap-full-dependency-readback.json`。

工具记录普通文件 hash、目录和链接目标，不跟随 symlink；外部链接目标的内容、
GPU/runtime兼容性、NAS 实际挂载和任务成功都**不由该清单证明**。没有清单、
半写清单、内容不一致，不能当作已完成交接。它不锁整个目录：seal 前让写入者
停写，发布后不原地修改。更合适的 artifact store/checksum 工具可以替代它。

## 启动时不要再探索这些已知坑

- 本次跑通的调度方式是 md-ai-kit **2.1.1** 的 `parallel_map`，不是 DDP。
  客户端路径曾为 `~/.local/state/clawspine/cluster-tools/md-ai-kit-2.1.1/bin/md_ai_kit`；
  使用现有认证，若已失效走平台当前官方登录，不在项目脚本保存 token。
- 目标镜像曾为
  `ccr-2i4yfocz-vpc.cnc.bj.baidubce.com/infra/ai-base:ubuntu22.04-sim5.1.0-lab_2.3.2-ray2.52.0-cu12.8_devel-v2`。
  这只是已测试 tag，不等于已核验 registry digest。其正确 Python 为
  `/opt/miniforge/envs/isaacray510/bin/python`，不是默认 Isaac 5.0 的环境。
- 已验证 Arena/Lab 源与辅助 overlay 经 NAS 提供，入口
  `scripts/cluster/isaac-python.sh` 接受 `CLAWSPINE_ARENA_ROOT`、
  `CLAWSPINE_PYTHON_OVERLAY`、`CLAWSPINE_ISAAC_PYTHON`。worker 需要显式 job env；
  开发机 export 不会自动成为 scheduler env。
- 调度容器内用 launcher 的 **process backend**，不要求安装或嵌套 Docker。
  CUDA_VISIBLE_DEVICES 不控制 Vulkan；核对实际 renderer index 与 GPU UUID。
- 原生发布 schema 曾拒绝 `git_workspace.repos[].dest_dir`。当前 materializer
  不输出它；固定 foundation/worker 路径由开发机在 NAS 上预先准备。
- 公开 OmniClient 缓存 seed 只包含 `https/`、`_cache.json` 等所需数据。
  `CLAWSPINE_ASSET_CACHE_SEED` 让每实例复制到独立可写 cache，**不带活跃锁**。
  不把历史 actor token、DSH home 或整个用户 cache 当作 warm seed。

集群不能访问模型 API 时，先确认开发侧或已授权出口能转发、worker 能访问该
出口，再使用仅承载模型流量的 relay。现有 `modelBaseURL` 只选择兼容端点，
**不会创建 relay**，也不代替 provider 的认证/协议适配。先做所选模型的最小
文字/图像/工具连通检查；没有可达路线则尚不能启动有意义的 agent 试验。
不要用 NAS 轮询替代实时模型请求，不把身体后端一起暴露。

命令与可选字段的唯一详细来源是
[runner 文档](../../../docs/benchmarks/parallel-rsi.md) 和代码；这里不复制第二份
完整 job schema。平台变更只检查受影响层，不无条件升级 SDK/驱动或重做全部部署。
确认新站点实情之后再提交；不要让旧站点字符串替代实际可用性检查。

## 普通用户可读的调度证据（2026-09-25）

md-ak 2.3 的 `logs` 默认读 console.log，只有 Creating K8s Job 时不能据此判断原因。
先读detail、目录及有界日志头：

```bash
md_ai_kit detail --job JOB_ID
md_ai_kit storage --job JOB_ID ls .md-ak
md_ai_kit storage --job JOB_ID --offset 0 --limit 12000 cat .md-ak/workload.log
```

此处有 FailedScheduling、GPU不足、taint/selector、挂载及镜像事件，不依赖
`admin.clusters`；管理员 Pod 接口403不代表普通作业证据不可读。
首条原因读有界日志头；当前原因先ls取得文件大小，再用非负offset读取尾部。
实测storage的offset=-1返回416，不能照搬logs的tail参数。只留摘要和关键事件。
例如目录列出大小184709字节，读取最后12000字节时offset为172709；文件增长时
重新取大小。部分CLI读取错误仍退出0，核对实际内容，不只看进程退出码。

`FailedScheduling/Insufficient nvidia.com/gpu`先检查普通池容量、taint和selector；
`FailedMount`检查目标NAS/fileset；`ErrImagePull/ImagePullBackOff`检查镜像；
`CrashLoopBackOff`再看worker进程日志。Creating Job或K8s Job phase=Running都
不能独自证明Pod/worker已启动。没有明确事件则保留未知，不猜成镜像问题。

集群 `total-used` 包含专用池，不能当作本任务可用容量。2026-09-25十小时轮次
57408/57419/57420的日志明确24节点GPU不足、其余CI/开发机taint或selector不匹配；
57415 KubeRay仍受同一GPU约束，更换任务后端不增加可用GPU。当天公开集群信息中
64个GPU资源计数属CI池。不要绕过专用池限制；确认普通池容量或按上一节准备
其他兼容集群。后来空闲不证明当时可调度。完整证据见
[本轮报告](../../../docs/self-evolution/qwen-10h-20260925.md)。

CLI的Recommended也只基于汇总空闲，不是作业可调度结论。需要拆分资源池时，
用当前md-ak环境的`ClusterAPI.get_all_clusters()`读取普通接口返回的
`node_gpu_details`/pool等字段；只输出相关卡型/资源池统计，缺字段时标未知。
不要打印认证信息或其他用户任务全文。启动阶段可低频读取有界日志；同原因
无变化不调用Codex重复分析，只在原因改变、恢复或需要外部介入时更新告警。

## 结果回流与下一代

worker 直接在 NAS 的 trial 目录写 result 与证据；运行中的目录不是成品。
已有 `claim.json` 没有 terminal result，汇总应显示 incomplete，不重复占用同一 ID。
作业结束后，在开发机对共享结果目录运行：

```bash
node scripts/cluster/collect.mjs "$EVO_BATCH" "$EVO_RESULTS" "$EVO_NEW_SUMMARY"
```

保留失败，分开读取 native end reason、communication、physical coverage 和 task
outcome。输出日志默认文字+tool-used图片+少量低频图；不要打包临时缓存或全传感器
连续视频。需要视频时另行声明范围和保留期。

下一代选定模块可复制到新的 candidate payload，附上初始/最终代码、依赖、实际
执行版本、来源 trial/parent generation、失败/恢复、评价与成本。随后再 seal。
私有判据和全知审计结果由外层保存；给下一代 agent 的经验应来自允许的观测和
公开反馈，不能把 hidden object locations / reference plan 混进模块说明。
它是待验证候选，不是自动批准；是否同任务复测或换任务测试，由当前研究问题决定。
并发候选合并/沙盒/VLA 固化不是现有程序自动完成的功能。
