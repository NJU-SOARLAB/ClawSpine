import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { readUnifiedJsonl, hashUnifiedArtifact, loadUnifiedTrial, normalizeUnifiedTrial, UNIFIED_AUDIT_IO_LIMITS, UNIFIED_AUDIT_IO_VERSION } from '../scripts/scene-bench/unified-audit-adapter.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const temporary = async t => { const path = await mkdtemp(join(tmpdir(), 'clawspine-streaming-loader-')); t.after(() => rm(path, { recursive: true, force: true })); return path; };

test('versioned I/O bounds are explicit and cannot relax goal predicates', () => {
  assert.equal(UNIFIED_AUDIT_IO_VERSION, 'clawspine.unified-audit-stream-io.v1');
  assert.equal(UNIFIED_AUDIT_IO_LIMITS.maxSourceBytes, 2 * 1024 ** 3);
  assert.equal(UNIFIED_AUDIT_IO_LIMITS.maxLineBytes, 8 * 1024 ** 2);
  assert.equal(UNIFIED_AUDIT_IO_LIMITS.maxPhysicalRecords, 50000);
});

test('large multi-chunk UTF-8 lines preserve all rows and exact source SHA', async t => {
  const directory = await temporary(t), path = join(directory, 'audit.jsonl');
  const rows = [{ seq: 0, payload: '三维像素'.repeat(30000) }, { seq: 1, nested: [1.5, { z: -0.0125 }] }];
  const raw = rows.map(JSON.stringify).join('\n') + '\n'; await writeFile(path, raw);
  const parsed = await readUnifiedJsonl(path, { highWaterMark: 113 });
  assert.deepEqual(parsed.records, rows); assert.equal(parsed.recordCount, 2); assert.equal(parsed.sha256, sha(raw));
  assert.equal(parsed.bytes, Buffer.byteLength(raw)); assert.equal((await hashUnifiedArtifact(path)).sha256, parsed.sha256);
});

test('truncated last line, empty file, malformed JSON, invalid UTF-8 and BOM reject', async t => {
  const directory = await temporary(t);
  const invalid = [Buffer.from('{"a":1}'), Buffer.alloc(0), Buffer.from('{broken}\n'), Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125, 10]), Buffer.from([239, 187, 191, 123, 125, 10])];
  for (const [index, bytes] of invalid.entries()) {
    const path = join(directory, String(index)); await writeFile(path, bytes);
    await assert.rejects(readUnifiedJsonl(path), /Incomplete|Malformed|BOM/);
  }
});

test('record/line/source/heap limits fail explicitly instead of discarding evidence', async t => {
  const directory = await temporary(t), path = join(directory, 'limits.jsonl');
  await writeFile(path, JSON.stringify({ payload: 'x'.repeat(2000) }) + '\n{}\n');
  await assert.rejects(readUnifiedJsonl(path, { maxLineBytes: 1000 }), /line byte limit/);
  await assert.rejects(readUnifiedJsonl(path, { maxRecords: 1 }), /record limit/);
  await assert.rejects(readUnifiedJsonl(path, { maxSourceBytes: 100 }), /bounded regular/);
  const many = join(directory, 'heap.jsonl'); await writeFile(many, '{}\n'.repeat(100));
  await assert.rejects(readUnifiedJsonl(many, { maxRetainedHeapBytes: 1 }), /retained-heap limit/);
  await assert.rejects(readUnifiedJsonl(path, { maxLineBytes: Infinity }), /Invalid positive/);
});

test('blank lines and CRLF JSON match legacy handling, and order is never sorted', async t => {
  const directory = await temporary(t), path = join(directory, 'ordered.jsonl'); await writeFile(path, '\n{"seq":2}\r\n{"seq":1}\n\n');
  const parsed = await readUnifiedJsonl(path);
  assert.deepEqual(parsed.records.map(row => row.seq), [2, 1]); assert.equal(parsed.physicalLineCount, 4);
});

function fixture() {
  const sceneHash = 'a'.repeat(64), sourceJoint = '/world/door', runtimeJoint = '/World/envs/env_0/scene/door';
  const manifest = { schemaVersion: 'clawspine.scene-runtime-suite.v1', sceneId: 'kitchen', robotId: 'g1-sim', sceneSourceSha256: sceneHash,
    privateJointBindings: { door: { jointPath: sourceJoint, unit: 'rad', lower: 0, upper: 1.6 } },
    tasks: Array.from({ length: 10 }, (_, index) => ({ id: `task-${index}`, missionText: '打开门。', budget: { wallSeconds: 100, simulationSeconds: 10 }, goals: [{ id: 'open', mode: 'occurred', publicAnchor: '打开门', predicate: { op: 'joint-range', jointPath: sourceJoint, unit: 'rad', minimum: 0.5, maximum: 1.6 } }] })) };
  const rows = Array.from({ length: 3 }, (_, sequence) => ({ schema: 'clawspine.unified-sim-sample.v1', runId: 'backend-1', sceneId: 'kitchen', robotId: 'g1-sim', embodiment: 'g1_wbc_joint_43dof', sequence, simTimeS: sequence / 10,
    clock: { kind: 'linux-monotonic', clockId: 'clock-one', capturedMonotonicMs: 1000 + sequence * 100 }, phase: sequence === 0 ? 'authoring' : 'ready',
    sceneJoints: { [runtimeJoint]: { path: runtimeJoint, unit: 'rad', position: 0, velocity: 0, lower: 0, upper: 1.6, source: 'live-PhysX-articulation-tensor' } }, execution: { status: 'idle' } }));
  const ready = { description: { protocol: 'clawspine.unified-sim.v1', robotId: 'g1-sim', embodiment: 'g1_wbc_joint_43dof', scene: { id: 'kitchen', assetSha256: sceneHash } }, initial: rows[0], automaticTaskResets: false, sceneOrObjectWritesAfterSpawn: 0 };
  const native = { schemaVersion: 'clawspine.scene-native-evidence.v1', trialEpisodeId: 'outer-1', submission: { messageId: 'rpc-one', sessionId: 'operator-one' }, executionTerminals: [], sourceArtifacts: [{ id: 'native-trace', path: '/synthetic-source-not-a-real-run.json', sha256: 'b'.repeat(64) }] };
  return { manifest, taskId: 'task-0', rows, ready, native };
}

test('stream-loaded input uses exactly the original normalizer and rejects its original order drift', async t => {
  const directory = await temporary(t), data = fixture();
  await writeFile(join(directory, 'ready.json'), JSON.stringify(data.ready));
  await writeFile(join(directory, 'audit.jsonl'), data.rows.map(JSON.stringify).join('\n') + '\n');
  await writeFile(join(directory, 'events.jsonl'), '\n');
  const nativeEvidencePath = join(directory, 'native.json'); await writeFile(nativeEvidencePath, JSON.stringify(data.native));
  const trial = await loadUnifiedTrial({ manifest: data.manifest, taskId: data.taskId, backendDir: directory, nativeEvidencePath });
  const direct = normalizeUnifiedTrial({ manifest: data.manifest, taskId: data.taskId, backendReady: data.ready, auditSamples: data.rows, backendEvents: [], nativeEvidence: data.native, sourceArtifacts: trial.sourceArtifacts });
  assert.deepEqual(trial, direct);
  const unordered = [data.rows[0], data.rows[2], data.rows[1]];
  await writeFile(join(directory, 'audit.jsonl'), unordered.map(JSON.stringify).join('\n') + '\n');
  await assert.rejects(loadUnifiedTrial({ manifest: data.manifest, taskId: data.taskId, backendDir: directory, nativeEvidencePath }), /clock regressed/);
});

// Compute the same pretty JSON bytes incrementally to avoid a second large
// allocation in the parity check. This helper writes no artifact or user data.
function prettyObjectDigest(value) {
  const hash = createHash('sha256'), write = text => hash.update(text), indent = (item, spaces) => JSON.stringify(item, null, 2).replaceAll('\n', '\n' + ' '.repeat(spaces));
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  write('{\n');
  entries.forEach(([key, item], index) => {
    write('  ' + JSON.stringify(key) + ': ');
    if (Array.isArray(item) && item.length) {
      write('[\n'); item.forEach((child, i) => write('    ' + indent(child, 4) + (i + 1 < item.length ? ',' : '') + '\n')); write('  ]');
    } else write(indent(item, 2));
    write((index + 1 < entries.length ? ',' : '') + '\n');
  }); write('}\n'); return hash.digest('hex');
}

test('optional real artifact I/O parity, not a new scored robot run', { skip: !process.env.CLAWSPINE_REAL_AUDIT_CASE }, async () => {
  const directory = process.env.CLAWSPINE_REAL_AUDIT_CASE;
  const manifest = JSON.parse(await readFile(join(directory, '../private-manifest.json'), 'utf8'));
  const taskId = directory.split('/').at(-1), before = await hashUnifiedArtifact(join(directory, 'result.json'));
  const expectedPath = process.env.CLAWSPINE_REAL_AUDIT_DERIVED ?? join(directory, 'derived-trial.json');
  const expected = await hashUnifiedArtifact(expectedPath);
  const trial = await loadUnifiedTrial({ manifest, taskId, backendDir: join(directory, 'runtime/physical'), nativeEvidencePath: join(directory, 'native-private/native-evidence.json'), trialBoundaryPath: join(directory, 'trial-boundary.json') });
  assert.equal(prettyObjectDigest(trial), expected.sha256, 'full normalized output must be byte-identical to the preserved baseline');
  assert.equal((await hashUnifiedArtifact(join(directory, 'result.json'))).sha256, before.sha256);
});
