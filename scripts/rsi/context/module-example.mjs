// API plumbing example only: a read-only native tool, not a robot task solution.
export const name = 'example-observation-module';
export const inject = ['clawspineRobot', 'tools'];
export function apply(ctx) {
  ctx.tools.register({
    name: 'example_robot_observation',
    description: 'Read the installed robot state through the same native tool pipeline.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    // Native DSH requires both a JSON output schema and an actual render
    // function. `type: 'json'` and `render: {kind:'json'}` are not this API.
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (_args, exec) => ctx.clawspineRobot.callTool('read_whole_body_state', {}, exec),
  });
}
