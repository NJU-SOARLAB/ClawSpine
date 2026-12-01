# @clawspine/mission-agent

Mission-level DSH Agent plugin. It owns business state and invokes HR Agents
through explicit proxy tools; it never receives raw perception, locomotion, or
emergency capabilities. The terminal ABI is
`mission_commit({ missionRunId, state, summary })`.

`enableManipulation` defaults to false. When explicitly true, the registered
Mission spec additionally allows read-only `read_manipulation_state` catalog
discovery and `invoke_hr_manipulation` (the domain-tools
provider must separately enable it). Mission requests Safeguard approval and
delegates the complete bounded approach/pick/carry/place objective as one VLA
episode, never as concurrent Navigation and joint commands. Completion requires
the trusted backend receipt; test-mode evidence is not a real VLA demonstration.
The default exported `missionAgent`, Web advisory scope, and base profiles are
unchanged.

`manipulationOnly: true` additionally requires `enableManipulation: true` and
removes Navigation/Vision proxy tools for deployments that do not install those
agents, such as the dedicated Arena profile. Mixed deployments keep those tools.
Manipulation HR still receives real RGB/depth; Mission selects only an exact goal
from the current backend catalog rather than inventing scene identifiers.

During an active typed Mission, `update_mission_state` is for non-terminal progress
and payload updates. Only `mission_commit` finalizes the active state and summary;
premature terminal writes are rejected without mutating the durable record.
