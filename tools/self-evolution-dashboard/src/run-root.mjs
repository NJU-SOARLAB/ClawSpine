import fs from 'node:fs';
import path from 'node:path';

/** Resolve an explicitly selected run before collectors can create runtime state. */
export function requireRunRoot(env=process.env) {
  const value=env.RUN_ROOT;
  if(typeof value!=='string'||!value.trim())throw new Error('RUN_ROOT must explicitly name an existing experiment directory containing run.json');
  const root=fs.realpathSync(path.resolve(value));
  if(!fs.statSync(root).isDirectory())throw new Error('RUN_ROOT must be a directory');
  const run=JSON.parse(fs.readFileSync(path.join(root,'run.json'),'utf8'));
  if(!run||typeof run!=='object'||Array.isArray(run)||typeof run.run_id!=='string'||!run.run_id)throw new Error('RUN_ROOT/run.json must contain a run_id');
  return root;
}
