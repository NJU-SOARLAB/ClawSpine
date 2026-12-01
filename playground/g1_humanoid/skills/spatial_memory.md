# Spatial Memory Skill — Mission Agent Guide

## Overview

You have access to a **spatial memory system** that stores and retrieves observations about the environment using vector similarity search and 3D coordinates. Use it to remember where you've seen objects, landmarks, and people.

## Available Tools

| Tool | Purpose | When to Use |
|------|---------|-------------|
| `query_spatial_memory(question)` | Fuzzy semantic search | "Where are the tools?", "What's near the door?" |
| `get_semantic_anchor(entity_name)` | Exact entity → 3D position | "Where is the red toolbox?" (precise coordinates) |
| `remember_spatial_observation(...)` | Store a new observation | After observing something noteworthy |

## Workflow: Finding an Object

1. **Check memory first**: `query_spatial_memory("Where is the red toolbox?")` or `get_semantic_anchor("red toolbox")`
2. **If found**: Use the returned coordinates to inform `navigate_to`
3. **If not found**: Use `get_camera_rgb` to look around, then explore

## Workflow: Recording Observations

When you observe something noteworthy:

1. `get_pose` — get your current global coordinates
2. `remember_spatial_observation(snapshot_text="**red toolbox** on workbench, metallic, ~30cm", pos_x=1.5, pos_y=2.3, pos_z=0.0)`

### Snapshot Format

Use compact markdown: `**entity_name** brief description, key attributes`

Examples:
- `**red toolbox** on workbench, metallic, ~30cm tall, lid open`
- `**Dr. Xu** at corner desk, working on laptop`
- `**exit door** east wall, double doors, fire extinguisher nearby`

## Important Notes

- **Coordinates**: Always use **global/world-frame** coordinates from `get_pose`. Never use body-frame (walk_to) coordinates.
- **Auto-fusion**: Nearby duplicate observations are automatically merged. No need to check before storing.
- **Memory is persistent**: Observations survive across conversation turns.
- **Spatial HR**: The `ask_spatial_memory` proxy tool delegates to the Spatial Memory HR agent for complex queries that need reasoning. For simple lookups, use `query_spatial_memory` or `get_semantic_anchor` directly.
