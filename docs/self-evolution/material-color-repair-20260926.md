# Habitat 观察图像材质颜色修复 · 2026-09-26

用户指出 Dashboard 的厨房原始画面灰暗，授权修复。Chrome 实际样式显示图片和祖先 opacity=1、filter=none；HTTP 影像字节与落盘 PNG 完全相同。原图224×224、RGB通道最高102、均值约44–47，未有ICC/gamma/alpha处理。

冻结场景5q7pvUzZiYa.glb的80个材质均含baseColorTexture与baseColorFactor=[0.4,0.4,0.4,1]；stage采用material shader。因此纹理颜色受到0.4倍材质颜色调制。这个系数是合法glTF内容，本次改变属于明确的观察条件修复，不能据此声称原资产转换器已被证明出错。

## 最小修改

`tools/self_evolution/habitat_material_repair.py` 在新目录衍生GLB、stage、scene、dataset、env及runtime index。只将明确匹配的纹理材质RGB系数0.4改为1，alpha及后续BIN块逐字节保留。几何、纹理、navmesh、相机、姿态、单位任务、运动参数与评分协议不变。不增加前端亮度滤镜，不改历史图像或运行中的冻结trial。

新条件记录source/derived hash、逐材质改动、BIN hash与condition_sha256；新index明确取消旧scored_admitted，要求新版本实际验收。旧条件分数与新条件必须分别记录，不能仅换图片继续声称原配对条件相同。

## 验证

- 20项本地材料修复、render probe和adapter测试通过。
- 验证输出新路径、原资产不变、纹理和几何BIN一致、alpha不变、非匹配材质不改变、外部纹理路径拒绝、协议和navmesh绑定不变。
- 实际GPU同姿态对照通过当前任务表登记独立development工作，原/neutral两臂顺序运行，每臂独立进程。仅采集，无actor或评分；结果待实际回执补充。

## 依据

- glTF材质基色系数是纹理颜色乘数：[Khronos glTF 2.0](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#material-pbrmetallicroughness-basecolorfactor)。
- Habitat-Sim0.3.3 flat材质路径仍传递材质颜色，单改flat/no_lights不能保证去掉0.4：[ResourceManager.cpp](https://github.com/facebookresearch/habitat-sim/blob/v0.3.3/src/esp/assets/ResourceManager.cpp#L2290-L2329)。本次不混入光照/shader改动。


## 用户收敛执行范围

用户随后明确无需直接介入任务，只需修好让后续版本体现。已停止追加验证派发/实验配置变更；没有激活新索引、重写当前任务或旧图。此前独立开发probe原4090作业57960因普通池满已停止；A800替代任务t-14f4c86c547b4945在收敛指令到达前已提交，后续仅保留其实际回执，不追加原生smoke。不得将prepared视为GPU验证通过。

修复代码包及四场景585处材质、两套各36任务运行索引已发布至独立namespace。现有负责人在下一次正常版本发布中使用新runtime index，即可让后续模型输入与Dashboard原图体现新材质颜色。实际激活和首次实测由该工作流完成。本线程只交付代码与准备资产，不改运行中的scene。

交接：`/home/user/develop/ClawSpineEvolution/restart-20260926/preparation/material-neutral-validation/rendering-repair-handoff.json`。
