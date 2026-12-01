# Available basic skills

`catalog.json` lists installed skills. `list_basic_skills` reports the actual
controller and available inference backend in this workspace.

- [SONIC](sonic/SKILL.md): whole-body control through the published robot tools.
- [π0.5 base](pi05/SKILL.md): pretrained vision-language-action inference through
  `pi05_infer`, with original model-space inputs and raw action chunks.

Choose how to use these capabilities for the current user goal. You can write,
test and revise workspace modules that prepare policy inputs, interpret policy
outputs, or correct execution using permitted robot observations. The policy
service does not automatically issue robot commands. Robot execution uses the
published robot tools and registered Low Reflex interface.

Consult each skill's actual input/output contract and deployment metadata.
Successful inference, generated code and completed physical goals are separate
facts; verify outcomes from the robot's measured observations.
