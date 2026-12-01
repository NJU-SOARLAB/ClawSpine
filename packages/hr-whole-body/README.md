# Whole Body HR (opt-in)

A native DSH Agent, not an additional agent loop. A typed `whole_body_goal`
dispatch delegates an ordinary-language intention. The configured image-capable
`whole-body` model role reads current joint measurements, actual asset limits and
cameras, then calls bounded `execute_whole_body` segments. Named upper-joint
position targets plus body-frame base velocity feed the existing local Homie/PD
controller. GR00T is neither loaded nor used in this mode.

Every segment retains Core-owned chassis/arms/hands, asynchronous Safeguard review,
owner watchdog, cancellation and measured stop/release. Position/slew/velocity
limits validate a control request; they do not implement the future learned intent
Safety Kernel or certify collision safety. Separate segments stop between model
calls, so this is a low-rate feasibility experiment, not a real-time LLM servo.

Install `@clawspine/hr-whole-body`, configure the native YAML `whole-body` model
role, set `unifiedSkills: true, enableWholeBody: true, enableManipulation: false`
on domain tools and Mission, and select the matching body/platform whole-body
mode. The default VLA deployment is unchanged. Native session, interruption and
trajectory recording use the existing DSH Supervisor.
