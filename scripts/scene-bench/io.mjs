import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { auditDesign, publicMissions } from './audit.mjs';
import { SCENE_SCHEMA, SUITE_SCHEMA, validateSchema } from './schema.mjs';

export async function fileSha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
const jsonBytes = value => `${JSON.stringify(value, null, 2)}\n`;
function hasPointer(value, pointer) {
  if (pointer === '') return true;
  if (!pointer.startsWith('/')) return false;
  for (const part of pointer.slice(1).split('/').map(item => item.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) return false;
    value = value[part];
  }
  return true;
}

export async function loadAndAudit(scenePath, suitePath) {
  const sceneFile = resolve(scenePath), suiteFile = resolve(suitePath);
  const [sceneBytes, suiteBytes] = await Promise.all([readFile(sceneFile), readFile(suiteFile)]);
  const scene = JSON.parse(sceneBytes), suite = JSON.parse(suiteBytes);
  const structureErrors = [];
  validateSchema(scene, SCENE_SCHEMA, '$scene', structureErrors);
  validateSchema(suite, SUITE_SCHEMA, '$suite', structureErrors);
  if (structureErrors.length) return { scene, suite, sceneFile, suiteFile, sceneBytes, suiteBytes, bindings: [], audit: auditDesign(scene, suite) };
  const verifiedArtifactIds = new Set(), sourceErrors = [], bindings = [];
  for (const source of scene.sourceArtifacts) {
    try {
      const path = await realpath(resolve(dirname(sceneFile), source.path));
      const details = await stat(path);
      if (!details.isFile()) throw new Error('Source is not a regular file');
      const digest = await fileSha256(path);
      if (digest !== source.sha256) throw new Error('SHA-256 does not match the declared source artifact');
      // A hash binds bytes, not the truth of their interpretation. JSON pointers
      // additionally ensure an evidence locator is not invented or out of range.
      if (extname(path).toLowerCase() === '.json') {
        if (details.size > 64 * 1024 * 1024) throw new Error('JSON evidence exceeds 64 MiB; export a bounded inspection artifact');
        const parsed = JSON.parse(await readFile(path, 'utf8'));
        for (const evidence of scene.evidence.filter(item => item.artifactId === source.id)) if (!hasPointer(parsed, evidence.locator)) throw new Error(`Evidence ${evidence.id} has no matching JSON pointer ${evidence.locator}`);
      }
      verifiedArtifactIds.add(source.id);
      bindings.push({ artifactId: source.id, sourcePath: path, sha256: digest, bytes: details.size });
    } catch (error) {
      sourceErrors.push({ code: 'source-verification-failed', path: `$scene.sourceArtifacts.${source.id}`, message: error.message });
    }
  }
  return { scene, suite, sceneFile, suiteFile, sceneBytes, suiteBytes, bindings, audit: auditDesign(scene, suite, { verifiedArtifactIds, sourceErrors }) };
}

export async function freezeDesign({ scenePath, suitePath, outputPath }) {
  const loaded = await loadAndAudit(scenePath, suitePath);
  if (!loaded.audit.readyForEvaluation) {
    const error = new Error('Design is not ready for evaluation; no tasks have been dropped or reclassified. Run audit for blockers.');
    error.audit = loaded.audit; throw error;
  }
  const output = resolve(outputPath);
  // Exclusive directory creation, not an overwrite-capable rename. On partial
  // failure the directory remains visibly incomplete without a freeze manifest.
  await mkdir(output, { recursive: false, mode: 0o700 });
  await writeFile(join(output, 'FREEZE-NOTICE'), 'A valid freeze requires freeze-manifest.json and all matching hashes. An absent manifest means this snapshot is incomplete.\n', { flag: 'wx', mode: 0o400 });
  await mkdir(join(output, 'evidence'), { mode: 0o700 });
  const frozenScene = structuredClone(loaded.scene), files = [];
  for (const source of frozenScene.sourceArtifacts) {
    const binding = loaded.bindings.find(item => item.artifactId === source.id);
    const relative = `evidence/${source.id}.artifact${extname(binding.sourcePath)}`;
    const target = join(output, relative);
    await copyFile(binding.sourcePath, target, 1); // COPYFILE_EXCL
    const digest = await fileSha256(target);
    if (digest !== source.sha256) throw new Error(`Source ${source.id} changed during snapshot; incomplete output retained at ${output}`);
    source.path = relative;
    files.push({ path: relative, sha256: digest, bytes: (await stat(target)).size });
  }
  const snapshots = [
    ['scene.json', jsonBytes(frozenScene)],
    ['suite.private.json', jsonBytes(loaded.suite)],
    ['public-missions.json', jsonBytes(publicMissions(loaded.suite))],
    ['design-audit.json', jsonBytes(loaded.audit)],
    ['scene.authoring-source.json', loaded.sceneBytes],
    ['suite.authoring-source.json', loaded.suiteBytes],
  ];
  for (const [name, bytes] of snapshots) {
    await writeFile(join(output, name), bytes, { flag: 'wx', mode: 0o400 });
    files.push({ path: name, sha256: await fileSha256(join(output, name)), bytes: (await stat(join(output, name))).size });
  }
  const manifest = { schemaVersion: 'clawspine.scene-task-freeze.v1', stage: 'frozen-evaluation', createdAt: new Date().toISOString(), sceneId: loaded.scene.sceneId, taskIds: loaded.suite.tasks.map(task => task.id), privateEvaluatorFile: 'suite.private.json', innerHarnessInputFile: 'public-missions.json', evaluated: false, accepted: false, disclaimer: loaded.audit.disclaimer, authoringSourceNames: { scene: basename(loaded.sceneFile), suite: basename(loaded.suiteFile) }, files };
  // Written LAST: only a successful verification establishes a complete freeze.
  await writeFile(join(output, 'freeze-manifest.json'), jsonBytes(manifest), { flag: 'wx', mode: 0o400 });
  return { outputPath: output, manifest, audit: loaded.audit };
}

export async function verifyFreeze(outputPath) {
  const output = resolve(outputPath);
  const manifest = JSON.parse(await readFile(join(output, 'freeze-manifest.json'), 'utf8'));
  if (manifest.schemaVersion !== 'clawspine.scene-task-freeze.v1' || manifest.stage !== 'frozen-evaluation' || manifest.evaluated !== false || manifest.accepted !== false || !Array.isArray(manifest.files)) throw new Error('Invalid freeze manifest');
  const required = ['scene.json', 'suite.private.json', 'public-missions.json', 'design-audit.json', 'scene.authoring-source.json', 'suite.authoring-source.json'];
  const paths = manifest.files.map(file => file.path);
  if (new Set(paths).size !== paths.length || required.some(path => !paths.includes(path))) throw new Error('Missing/duplicate required freeze file bindings');
  for (const file of manifest.files) {
    if (typeof file.path !== 'string' || file.path.startsWith('/') || file.path.split('/').some(part => part === '..' || part === '') || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new Error('Unsafe freeze file path or invalid binding');
    const target = await realpath(join(output, file.path));
    if (!target.startsWith(`${await realpath(output)}/`)) throw new Error('Frozen file escaped the snapshot directory');
    if (await fileSha256(target) !== file.sha256 || (await stat(target)).size !== file.bytes) throw new Error(`Frozen file integrity mismatch: ${file.path}`);
  }
  const loaded = await loadAndAudit(join(output, 'scene.json'), join(output, 'suite.private.json'));
  if (!loaded.audit.readyForEvaluation) throw new Error('Frozen design no longer passes admission audit');
  if (loaded.scene.sourceArtifacts.some(source => !paths.includes(source.path)) || paths.length !== required.length + loaded.scene.sourceArtifacts.length) throw new Error('Source evidence is not fully bound by freeze manifest');
  const publicProjection = JSON.parse(await readFile(join(output, 'public-missions.json'), 'utf8'));
  if (JSON.stringify(publicProjection) !== JSON.stringify(publicMissions(loaded.suite))) throw new Error('Public task input differs from safe mission-only projection');
  if (JSON.stringify(manifest.taskIds) !== JSON.stringify(loaded.suite.tasks.map(task => task.id))) throw new Error('Frozen task list differs from private suite');
  return { verified: true, fileCount: manifest.files.length, taskCount: manifest.taskIds.length, evaluated: false, accepted: false };
}
