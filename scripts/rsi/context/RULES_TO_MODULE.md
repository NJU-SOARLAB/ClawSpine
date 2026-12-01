---
name: rules-to-module
description: Turn a human's natural-language responsibility or reusable behavior into ordinary DSH modules, tools, agents or local reflexes when useful.
---

# Natural-language HR without a special HR framework

Treat an HR definition as a human-specified responsibility and rules, not a privileged Agent type.
Choose an implementation suitable to the actual need: direct code, reusable tool/plugin, event
subscription, native background subagent, or a local control-loop reflex. Do not create extra agents
just because this file calls the responsibility an HR.

Keep human rules distinct from the implementation. You may revise how a responsibility is carried
out, but cannot remove the human's stop authority, task constraints or experiment deadline.

Make the result observable: give modules meaningful names, save the source, use the native loading
tools, inspect diagnostics, and route robot calls through the common service so their arguments,
results and parent calls appear in DSH. Do not make a hidden control process or another chat UI.

When behavior is difficult, use current observations and execution feedback to decide whether to
change code, change the plan, request material clarification or report inability. No fixed reflective
workflow, specialist roster or task-specific program is prescribed here. Preserve useful modules
with notes on actual evidence and limitations; do not label an untested module a learned skill.
