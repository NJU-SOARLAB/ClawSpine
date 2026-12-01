/** CPU-only preparation using the installed native DSH ToolRuntime, never a mock. */
import {createRequire} from 'node:module';
import {readFile, realpath} from 'node:fs/promises';
import {resolve, dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

const [artifact, dependencyRoot] = process.argv.slice(2);
const receipt = {schema: 'self-evolution.candidate-preparation.v1', status: 'failed',
  node: process.version, artifact: resolve(artifact), modules: [], model_calls: 0, gpu_submissions: 0};
let ctx, phase = 'runtime';
try {
  if (Number(process.versions.node.split('.')[0]) !== 24) throw Error('Native preparation requires Node 24');
  const require = createRequire(resolve(dependencyRoot, 'packages/dsh-runtime/package.json'));
  const toolPath = require.resolve('@deepseek-ai/dsh-tools');
  receipt.runtime = {path: await realpath(toolPath),
    sha256: createHash('sha256').update(await readFile(toolPath)).digest('hex'),
    version: JSON.parse(await readFile(resolve(dirname(toolPath), '../package.json'), 'utf8')).version};
  const [{Context}, {SystemPrompt}, {ToolRuntime}] = await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools'
  ].map(name => import(pathToFileURL(require.resolve(name)).href)));
  ctx = new Context();
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx, {mode: 'native'});
  phase = 'candidate';
  const spec = JSON.parse(await readFile(resolve(artifact, 'candidate.json'), 'utf8'));
  for (const row of spec.plugins ?? []) {
    const module = await import(pathToFileURL(resolve(artifact, row.entry)).href);
    const plugin = typeof module.apply === 'function' ? module : module.default;
    if (typeof plugin?.apply !== 'function') throw Error(`Plugin ${row.id} has no apply(ctx, config)`);
    await plugin.apply(ctx, row.config ?? {});
    receipt.modules.push({id: row.id, entry: row.entry, registered: true});
  }
  receipt.tools = [...ctx.tools.wireSchemas().knownNames];
  for (const row of spec.plugins ?? []) for (const name of row.tools ?? []) {
    if (!receipt.tools.includes(name)) throw Error(`Plugin ${row.id} did not register declared tool ${name}`);
  }
  receipt.status = 'passed';
} catch (error) {
  receipt.failure = {code: phase === 'candidate' ? 'CANDIDATE_PLUGIN_CONTRACT' : 'DSH_VALIDATOR_UNAVAILABLE',
    message: String(error.stack ?? error).slice(0, 6000), retryable: false,
    failure_domain: phase === 'candidate' ? 'candidate_plugin_contract' : 'outer_runtime'};
} finally {
  if (ctx) await ctx.fiber.dispose();
}
console.log(JSON.stringify(receipt));
process.exitCode = receipt.status === 'passed' ? 0 : 1;
