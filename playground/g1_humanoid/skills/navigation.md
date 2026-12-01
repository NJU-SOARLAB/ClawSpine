# Navigation Skill — Mission Agent Guide

## Architecture

You operate in a **layered control hierarchy**:
- **You (Mission Agent)** = High-level decision maker. Understand task intent, observe environment, set goals.
- **navigate_to tool** = This IS the Navigation High Reflex (Navigation HR). It's an autonomous sub-agent that handles obstacle avoidance and motion control.

**关键理解：`navigate_to` 就是 Navigation HR。调用 navigate_to 就是把任务交给了 Navigation HR。不存在"等待 Navigation HR 响应"这回事——调 navigate_to 就已经在用它了。**

## Current Navigation Backend: Reactive (walk_to + Depth Avoidance)

The default `navigate_to` uses **reactive visual navigation**:
- RGB camera to identify environment and goal direction
- Depth camera to detect obstacles in real-time
- `walk_to` + `turn_to` for movement (max 2m per step)
- No external path planner dependency — all obstacle avoidance is vision-based


## How to Use navigate_to

### ✅ Correct: One complete task description with rich environment context

```
navigate_to("Walk to the red box in the corner of the room.
Current environment: I'm in the center of a ~5m×4m office. There's a desk
about 2m ahead. The red box is to my front-left, roughly 3m away, placed
against the wall. There appears to be a passable gap between the desk and the box.")
```

Your description should include:
1. **Goal**: Where to go, what to find (natural language)
2. **Environment context**: What you've observed around you (from previous camera captures)
3. **Spatial hints**: Approximate direction and distance (if known)
4. **Constraints**: Known obstacles, terrain limitations, etc.

### ❌ Wrong: Decomposing navigation into substeps yourself

Do NOT do this:
- ❌ "Turn right 45°" → "Walk forward 2m" → "Turn left 30°" → "Walk to target"
- ❌ Calling navigate_to 3 times to walk 3 segments toward the same destination
- ❌ Putting specific coordinates or angles in the navigate_to description
- ❌ 说"将信息传给 Navigation HR"或"等待 Navigation HR 响应"——你不需要"传给"谁，直接调用 navigate_to 就行

navigate_to 会自己决定 HOW to get there（使用 walk_to + 深度避障 + 视觉观察）。

## When to Call navigate_to Multiple Times

Only when the task itself involves **multiple semantically distinct destinations**:
- ✅ "Go to the kitchen to get water, then return to the living room" → Two separate navigate_to calls
- ✅ "Patrol three rooms" → Three navigate_to calls (one per room)
- ❌ "Go to the end of the hallway" → One navigate_to is enough

## Event Handling

During navigate_to execution, you will receive:
- **navigation_progress**: Progress update — usually no intervention needed
- **navigation_completed**: Destination reached ✅
- **navigation_blocked**: Path obstructed — may need your help with new strategy
- **navigation_failed**: Navigation failed — reassess the task

When you receive **navigation_blocked**:
1. Provide more environment info and re-call navigate_to with a revised description
2. Adjust the goal (e.g., pick a different reachable location)
3. Inform the user that the current path is unreachable

## 👁️ 主动观察是你的核心职责

**你必须主动用视觉工具观察环境**——这是你给 navigate_to 提供高质量描述的基础，也是完成所有任务的前提。

### 你应该频繁使用的感知工具：
- **get_camera_rgb**: 拍照观察环境——识别物体、判断方向、理解空间布局
- **get_camera_depth**: 深度图——理解距离、判断通行性
- **get_pose**: 获取当前位置和朝向
- **get_imu**: 姿态和运动状态
- **get_battery**: 电量

### 观察的目的：
1. **为 navigate_to 提供丰富的环境描述**——你观察得越仔细，navigate_to 执行得越好
2. **理解任务环境**——找物体、识别场景、判断空间关系
3. **验证导航结果**——navigate_to 完成后，拍照确认是否到达正确位置
4. **与其他任务结合**——观察不只是为了导航，还用于回答用户问题、描述环境等

### ⚠️ 不要做的事：
- **不要自己用 walk_to + turn_to 组合来模拟导航**——navigate_to 内部已经封装了视觉避障
- 如果 navigate_to 不可用，报告用户，不要盲走

## Typical Workflow

1. `get_camera_rgb` → **主动观察**，理解当前环境
2. `navigate_to("目标描述 + 你观察到的环境信息")` → 把丰富的环境上下文传给导航
3. Wait for navigation_completed / blocked / failed
4. `get_camera_rgb` → **再次观察**，确认结果，决定下一步
