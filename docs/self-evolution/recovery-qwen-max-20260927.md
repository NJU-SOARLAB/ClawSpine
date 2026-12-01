# 2026-09-27 恢复诊断使用百炼 Qwen3.8-Max

用户要求将额外恢复agent独立切到百炼Token Plan `qwen3.8-max`，请求推理档位`high`，主Controller仍使用`krill/gpt-6-astra`。本次不更换导航actor或独立科学评审的模型配置。

## 调用与身份

仍使用原生Codex CLI的只读side会话，经Token Plan Responses端点`https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`。诊断路由由`recovery_agent.diagnostic`配置，owner路由独立保留；诊断回执必须匹配诊断model/provider，接续消息使用owner的model/provider。旧配置未指定diagnostic时保持兼容。

独立profile为`bailian-recovery`，只保存端点、模型元数据和已有私有凭据文件的引用，不将密钥写入任务或仓库。服务不依赖交互shell环境；运行时只读取被选provider的键。profile与声明provider不一致时失败，不静默回退。模型/费用/checkpoint记录使用真实配置的诊断provider。

调用请求保留`high`。[百炼官方参数](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses)定义Qwen3.8的`high`映射为`xhigh`；这是服务方定义，不冒称从输出测得推理档位。Token Plan支持当前Codex与该模型的Responses接口，区别于旧Coding Plan：[接入文档](https://help.aliyun.com/zh/model-studio/codex)。

## DNS修复

首轮原生探针因DNS不可用失败，记录未删。根因一：`/etc/systemd/resolved.conf.d/90-wuying-cloud-dns.conf`强制将所有`aliyuncs.com`交给两个无响应的旧云DNS，覆盖原有正常Tailscale解析。已备份并停用该覆盖文件，重启resolver并恢复既有Tailscale根域路由，移除排障期间临时单域名规则。TokenPlan、DashScope、CodingPlan及Krill域名均正常解析；没有hosts记录或固定服务IP。

根因二：side隔离把`/run`隐藏，而`/etc/resolv.conf`实际链接到`/run/systemd/resolve/`，导致隔离进程无法读取系统解析器。现只读映射真实resolver文件，继续隐藏其他服务socket；不复制固定DNS结果、不关闭TLS证书检查。

## 真实验证

原生Codex CLI成功使用`qwen3.8-max / bailian-token-plan / high`完成合成的证据不足诊断，返回合法`needs_attention`，输入1803、输出466 tokens；本次探针不修改run、不派发机器人。模型列表HTTP200且明确包含`qwen3.8-max`。成功SID `01a0e236-3f61-7c71-b190-ba86230b685a`，进程/私有配置已释放。

本地HTTP fixture确认请求实际model与high，用量归属所选provider；只读能力不含shell、文件读取、图像、goal或外部connector。此CLI对自定义模型可能仍广告不可执行的`request_user_input`，不能将其描述成绝对空tools数组。已注册的外部工具与修改实验权限仍隔离。回归保留这一事实。

运行目录377项完整回归通过，Dashboard480项通过；一次旧10秒CLI退出等待时限触发失败，调整该测试的本地操作时限至30秒后单测及完整复跑通过，未修改生产诊断超时。页面显示诊断Qwen与主Controller GPT两个独立身份，桌面及390px验证通过。

证据在当前run父目录`verification/recovery-qwen-max-20260927/`。发布/实际加载回执后续追加；仅配置或探针通过不作为真实故障已自动恢复的证据。

## 实际加载

原生部署`t-a4cdfc1629b9467f`完成，运行版本`c6fc02fc1b61ce45dad1-86cb39de`实际加载。`recovery_agent.diagnostic`保存`bailian-recovery / bailian-token-plan / qwen3.8-max / high`，服务已热重载；owner配置逐字段与切换前相同，原SID继续工作。

Dashboard发布`42da4711389f34730911870108ae78aa97f845ca3b82569e050b7c0556fb2e56`在8895/8908均返回上述diagnostic配置与独立GPT-6 owner身份；真实浏览器桌面/390px显示核验通过。恢复当前为idle，没有制造真实故障或改历史科学结果以演示自动恢复。
