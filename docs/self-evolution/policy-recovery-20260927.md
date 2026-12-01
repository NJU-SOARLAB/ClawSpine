# 2026-09-27 C17 评审与 Controller 误报恢复

本次按用户明确要求，复用此前新会话、较窄任务交接和保存证据评审的恢复流程。未使用UU远程，未更换模型、提供方或权限，未关闭任何检查；旧错误与会话历史保留。

## 原始中断

北京时间06:26:57，C17独立冒烟reviewer被`cyber_policy`拒绝；06:29:45，owner同类拒绝。旧owner SID为`01a0dcff-c2d7-7382-81d8-ae5e38dddecc`，执行层正确保留`CODEX_POLICY_BLOCK`并停止自动重复。此时没有运行或排队的实验任务。

受影响任务`t-e9e3855070024047`、候选`C17-rxr-descriptive-checkpoint-20260927`，只有一次attempt。机器人body已完成、job58319已成功终结且释放。公开任务为观察相机、一次小幅左转、比较画面、检索初始视角、STOP。原reviewer没有科学pass/fail判定，后续六批评测均为依赖不可用且0attempt。

## 恢复动作

先备份数据库与配置并记录475条已有测量及原始证据哈希。通过原生rotate保留旧SID并登记接续原因，以相同`krill / gpt-6-astra / high`启动新SID `01a0e1a5-5bfd-7ef0-afb8-22cfd4d4115b`。工作目录保持`source/tools/self_evolution`，首条任务仅处理C17保存证据的八项评审。此前错误仍保留在事实记录，没有宣称服务端已解除限制，也不保证新会话不命中缓存。

这种明确允许的任务缩小范围与必要上下文后重试，符合[官方处理说明](https://help.openai.com/en/articles/20001326-additional-safety-checks-for-biological-and-cybersecurity-requests-in-chatgpt-codex-and-the-api)；服务端具体误判原因仍不可从本地确定。

新owner实际读取两张原图、完整原始模型输出、工具调用、记忆返回、STOP与释放回执，处理摘要截断，按冻结`actor-task-v2`八项判断并通过原生`smoke-review`登记pass。保留一处模型描述局部物体不准确的说明，不把外层恢复当作完整导航成功。记录`body_reexecuted=false`，原始attempt、拒绝和费用完整保留。

## 实际推进

原六批24 DEV＋12 selection恢复，任务ID和固定输入不变。作业58403–58408已提交；15:01左右核对时4项RUNNING、2项SUBMITTED。两个Dashboard均已高亮DEV和selection。原始证据文件哈希一致，恢复时475条已有测量整体哈希一致。未增加机器人冒烟attempt，没有新导航改善结论。

15:03:23新owner首轮正常完成、无错误，随后同新SID自动续接`t-c91f7bb638734b1f`，`last_error=null`；不是仅创建一个未执行的会话。实际评审说明为`reports/c17-saved-smoke-review-20260927.json`，恢复回执为`smoke-reviews/t-e9e3855070024047/9fdf33e94c4f4faca1eb/execution.json`。

本次没有改源码或重启部署。证据、配置备份、原错误时间与恢复回执位于运行父目录`verification/policy-recovery-20260927/`，包含`original-policy-events.json`、`original-evidence-hashes.json`、`recovery-result.json`。
