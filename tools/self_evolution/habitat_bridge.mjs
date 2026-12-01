/** Fresh v2 trial lifecycle; reuses the native DSH worker without legacy budget gates. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runWorker } from '../../playground/benchmark/navigation/habitat/trial-worker.mjs';
const trial = JSON.parse(readFileSync(process.argv[2], 'utf8'));
await runWorker(process.argv.slice(2), {
  ownedProcessGroup: true,
  setupScript: fileURLToPath(new URL('./habitat_adapter.py', import.meta.url)),
  maxModelCalls: trial.integration_smoke?.max_model_calls,
  validateLaunch(value) {
    if (value.schema !== 'self-evolution.habitat-trial.v2' || !process.env.NAVIGATION_SCHEDULER_JOB_ID)
      throw new Error('V2_SCHEDULED_TRIAL_REQUIRED');
    const remaining = value.deadline_epoch * 1000 - Date.now();
    const totalMs = (value.wall_seconds + value.startup_seconds + value.cleanup_seconds) * 1000;
    if (!Number.isFinite(remaining) || remaining < totalMs) throw new Error('INSUFFICIENT_V2_TRIAL_TIME');
    return { totalMs, hardEnd: value.deadline_epoch * 1000 };
  },
});
