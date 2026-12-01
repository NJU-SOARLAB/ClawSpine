/** Public task/media bindings. Never export private goals or unbound instructions. */
const object = value => { if (typeof value !== 'string') return value || {}; try { return JSON.parse(value); } catch { return {}; } };
const episodeId = episode => episode?.binding?.episode_id || episode?.integration_evidence?.evaluation?.episode_id || episode?.smoke_evidence?.binding?.episode_id;
const instant = value => typeof value === 'number' ? new Date(value * 1000).toISOString() : value || null;
const bool = value => value === true || value === 1;

export function publicMediaFacts({media,task={},spec={},attempt={},evaluations=[],holdoutRevealed=false}) {
  const result=object(attempt.result),units=Array.isArray(spec.units)?spec.units:[];
  const id=media.episode_id || (units.length===1 ? units[0].episode_id : null);
  const episode=(result.episodes || []).find(e=>id && episodeId(e)===id);
  const evidence=(result.smoke_evidence || []).find(e=>id && e.binding?.episode_id===id);
  const binding=episode?.binding || evidence?.native_binding || evidence?.binding || {};
  const split=spec.split || binding.split || media.split || task.split || null;
  // Selection observations and instructions remain outside public demos.
  if([spec.split,binding.split,media.split,task.split].includes('selection'))return null;
  if(!holdoutRevealed && [spec.split,binding.split,media.split,task.split].includes('holdout'))return null;
  const bound=units.filter(u=>id && u.episode_id===id);
  const unit=bound.length===1?bound[0]:null;
  // A task instruction is public only when tied to an actual benchmark episode.
  const instruction=['smoke','evaluate'].includes(task.kind) && typeof unit?.instruction==='string' ? unit.instruction : null;
  const measured=evaluations.find(e=>id && e.attempt_id===attempt.id && e.episode_id===id && (!e.task_id || e.task_id===task.id)) || episode?.integration_evidence?.evaluation;
  const review=split==='smoke' ? result.smoke_review : null;
  const metrics=object(measured?.metrics);
  return {...media,task_id:task.id || media.task_id,episode_id:id || undefined,split,
    model:binding.model || measured?.model || media.model || spec.model || task.model,
    candidate_id:binding.candidate_id || media.candidate_id || task.candidate_id,
    scope:media.scope || task.scope,task_instruction:instruction,
    task_instruction_source:instruction?{kind:'controller_task_spec',task_id:task.id,episode_id:id,field:'units.instruction'}:null,
    task_instruction_status:instruction?'bound':unit?'instruction_unavailable':'episode_unbound',
    task_kind:task.kind,smoke_verdict:review?.verdict || null,smoke_summary:review?.summary || null,
    outcome:episode?.outcome || result.outcome || media.outcome,
    task_success:split==='smoke'?null:measured ? (bool(measured.valid)?bool(measured.success):null) : media.task_success ?? null,
    scored:split==='smoke'?false:measured?bool(measured.valid):media.scored ?? false,
    measurement_valid:measured?bool(measured.valid):null,
    metrics:Object.fromEntries(['spl','distance_to_goal','steps_taken','path_length','ndtw'].filter(key=>typeof metrics[key]==='number').map(key=>[key,metrics[key]])),
    source_evidence:{...media.source_evidence,
      receipt_path:media.source_evidence?.receipt_path || measured?.receipt_id || episode?.artifacts?.native?.receipt || episode?.artifacts?.native_result || attempt.id,
      source_started_at:media.source_evidence?.source_started_at || instant(attempt.started_at),
      source_finished_at:media.source_evidence?.source_finished_at || instant(attempt.ended_at),
      task_instruction_source:instruction?'state.sqlite · tasks.spec · units.instruction':null}};
}
