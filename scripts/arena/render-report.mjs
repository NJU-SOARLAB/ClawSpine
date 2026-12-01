#!/usr/bin/env node
/** Offline presentation of existing scored artifacts, never an acceptance evaluator. */
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readTaskSuite } from "./task-suite.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sourceDiagram = resolve(here, "../../docs/demos/arena-mobile-manipulation-framework.svg");
const knownArtifacts = [
  ["task-result.json", "任务结果"], ["native-receipt.json", "原生 LLM / 工具回执"],
  ["physical-result.json", "物理 witness"], ["core-receipt.json", "Core 释放回执"],
  ["physical-last-observed.json", "最后物理观测"], ["recording/recording.json", "录制证据"],
  ["native/mission-operator.json", "Operator 轨迹"], ["native/mission-agent.json", "Mission 轨迹"],
  ["native/hr-manipulation.json", "Manipulation HR 轨迹"], ["native/hr-safeguard.json", "Safeguard 轨迹"],
];
const views = ["dsh", "first-person", "third-person"];
const labels = { completed: "在线检查完成 · 仍需独立核验", failed: "失败", blocked: "阻塞", cancelled: "取消", "not-run": "未运行 / 尚无结果" };
const boundedText = (value, max = 8192) => typeof value === "string" ? value.slice(0, max) : "";
const html = (value) => String(value).replace(/[&<>"']/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const md = (value) => html(value).replace(/[\\`*_[\]{}()!|>#]/gu, "\\$&").replace(/\r?\n/gu, " ");
const time = (value) => Number.isSafeInteger(value) && value >= 0 ? new Date(value).toISOString() : "未记录";

async function existingFile(root, relative) {
  const candidate = join(root, relative);
  let metadata;
  try { metadata = await lstat(candidate); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("Report artifact must be a scoped regular file");
  const actual = await realpath(candidate);
  if (!actual.startsWith(`${root}${sep}`)) throw new Error("Report artifact escaped its scoring directory");
  return { path: actual, bytes: metadata.size, href: relative.split(sep).map(encodeURIComponent).join("/") };
}
async function maybeJson(root, relative, maxBytes = 1024 * 1024) {
  const file = await existingFile(root, relative);
  if (file === undefined) return undefined;
  if (file.bytes > maxBytes) throw new Error("Report JSON exceeds its size bound");
  return JSON.parse(await readFile(file.path, "utf8"));
}

export async function loadGallery(scoringDir) {
  if (!isAbsolute(scoringDir)) throw new Error("An absolute scoring directory is required");
  const root = await realpath(scoringDir);
  if (!(await lstat(root)).isDirectory()) throw new Error("Scoring directory unavailable");
  const plan = await existingFile(root, "task-suite.json");
  if (!plan || plan.bytes > 128 * 1024) throw new Error("Bounded frozen task suite required");
  const { suite, sha256 } = readTaskSuite(plan.path);
  const summary = await maybeJson(root, "suite-result.json");
  if (summary !== undefined && (summary.schema !== "clawspine.arena-task-suite-result.v1"
    || summary.suiteId !== suite.suiteId || summary.plannedTrials !== 10
    || typeof summary.accepted !== "boolean" || (summary.suiteSha256 !== undefined && summary.suiteSha256 !== sha256))) {
    throw new Error("Summary does not match this fixed scored suite");
  }
  const tasks = [];
  for (const task of suite.tasks) {
    const record = await maybeJson(root, `${task.taskId}/task-result.json`);
    if (record !== undefined && (record.schema !== "clawspine.arena-task-attempt.v1" || record.taskId !== task.taskId
      || record.seed !== task.seed || record.scenario !== task.scenario || !Object.hasOwn(labels, record.status))) {
      throw new Error("Task result identity or schema does not match its fixed slot");
    }
    const video = await existingFile(root, `${task.taskId}/recording/dsh-live.mp4`);
    const artifacts = [];
    for (const [relative, label] of knownArtifacts) {
      const file = await existingFile(root, `${task.taskId}/${relative}`);
      if (file) artifacts.push({ href: file.href, label });
    }
    const declaredViews = views.filter((view) => record?.videoViews?.includes(view));
    const queryCount = Number.isSafeInteger(record?.vlaQueries) && record.vlaQueries >= 0 ? record.vlaQueries : null;
    tasks.push({ taskId: task.taskId, seed: task.seed, scenario: task.scenario,
      instruction: boundedText(task.instruction), status: record?.status ?? "not-run",
      failure: boundedText(record?.failure, 2000), missionRunId: boundedText(record?.missionRunId, 256),
      episodeId: boundedText(record?.physicalEpisodeId, 256), queryCount,
      submissionMethod: record === undefined ? "未记录" : record.submissionMethod === "native-session-prompt-http"
        ? "native API · 非人工网页输入" : "未识别的输入来源（不推断为浏览器）",
      startedAt: time(record?.startedAtMs), endedAt: time(record?.endedAtMs),
      video: video && video.bytes > 0 ? { href: video.href, bytes: video.bytes } : null,
      recordingAttested: record?.recording?.source === "actual-x11-window"
        && record.recording.status === "recorded" && record.recording.complete === true,
      declaredViews, perTaskVisualAuditPending: record?.videoEvidence?.perTaskVisualAuditPending !== false,
      artifacts });
  }
  return { root, suiteId: suite.suiteId, suiteSha256: sha256,
    summary: summary === undefined ? null : {
      mode: boundedText(summary.mode, 32) || "未记录", accepted: summary.accepted,
      successes: Number.isSafeInteger(summary.successes) && summary.successes >= 0 && summary.successes <= 10 ? summary.successes : null,
      preliminaryOnlineAcceptance: summary.preliminaryOnlineAcceptance === true,
      independentPhysicalReplayRequired: summary.independentPhysicalReplayRequired !== false,
      independentVideoAuditRequired: summary.independentVideoAuditRequired !== false,
      runnerFailure: boundedText(summary.runnerFailure, 2000), endedAt: time(summary.endedAtMs),
    }, tasks };
}

function statusText(gallery) {
  if (gallery.summary === null) return "尚无正式总成绩；以下为已存在证据的目录";
  return gallery.summary.accepted ? "成绩文件标记 accepted=true；报告仅展示，须核对独立审计"
    : "尚未最终验收通过（accepted=false）";
}
export function renderGalleryHtml(gallery, diagram) {
  if (/<script|<foreignObject|\son[a-z]+\s*=|(?:href|src)\s*=\s*["']https?:/iu.test(diagram)) throw new Error("Framework diagram must be an offline passive SVG");
  const summary = gallery.summary;
  const cards = gallery.tasks.map((task) => `<section class="task" id="${html(task.taskId)}">
<div class="task-header"><h2>${html(task.taskId)}</h2><span class="badge ${task.status === "completed" ? "online" : "pending"}">${html(labels[task.status])}</span></div>
<p class="meta">seed ${task.seed} · ${html(task.scenario)} · ${html(task.submissionMethod)}</p>
<blockquote>${html(task.instruction)}</blockquote>
${task.video ? `<video controls preload="metadata" src="${html(task.video.href)}" aria-label="${html(task.taskId)} window video artifact"></video>`
    : '<div class="missing">未找到本例真实窗口视频。此处不是成功录像占位图。</div>'}
<p class="meta">声明的视图：${html(task.declaredViews.join(" / ") || "未报告")} · ${task.perTaskVisualAuditPending ? "逐视频视觉审计未确认完成" : "结果记录标记视觉审计已完成"}</p>
<p class="meta">${task.recordingAttested ? "录制器标记真实窗口录制已完成；这不替代视觉核验。" : "录制来源或完成证据尚未核验，不能仅凭视频文件存在认定已交付。"}</p>
${task.failure ? `<p class="failure">失败原因：${html(task.failure)}</p>` : ""}
<dl><dt>真实 VLA 查询数</dt><dd>${task.queryCount ?? "未报告"}</dd><dt>Mission run</dt><dd>${html(task.missionRunId || "未报告")}</dd><dt>物理 episode</dt><dd>${html(task.episodeId || "未报告")}</dd><dt>开始 / 结束</dt><dd>${html(task.startedAt)} / ${html(task.endedAt)}</dd></dl>
<nav aria-label="${html(task.taskId)} evidence">${task.artifacts.map((file) => `<a href="${html(file.href)}">${html(file.label)}</a>`).join(" ") || '<span class="meta">尚无本例结果文件</span>'}</nav></section>`).join("\n");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ClawSpine 移动操作 · 十任务证据报告</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: file:; media-src 'self' file:; base-uri 'none'; form-action 'none'">
<style>body{margin:0;background:#f3f6fa;color:#192940;font:15px/1.65 system-ui,sans-serif}main{max-width:1440px;margin:auto;padding:28px}h1{font-size:30px;margin:0 0 12px}h2{font-size:20px;margin:0}.banner{background:#fff5de;border:1px solid #dfc28a;border-radius:14px;padding:18px 22px}.meta{color:#607189;font-size:13px;overflow-wrap:anywhere}.framework{margin:24px 0;background:white;border:1px solid #d4dfeb;border-radius:16px;overflow:hidden}.framework svg{width:100%;height:auto;display:block}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,570px),1fr));gap:22px}.task{background:white;border:1px solid #d4dfeb;border-radius:15px;padding:22px;min-width:0}.task-header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.badge{font-size:12px;padding:4px 9px;border-radius:20px}.online{background:#e8f4ed;color:#246644}.pending{background:#fff1d8;color:#8c6220}blockquote{margin:16px 0;padding:12px 16px;background:#f4f7fb;border-left:3px solid #5a86bf;white-space:pre-wrap}video{display:block;width:100%;background:#131b26;aspect-ratio:16/9}.missing{padding:48px 16px;border:1px dashed #b7c5d6;color:#697a90;text-align:center;background:#f8fafc}.failure{color:#a33232;white-space:pre-wrap}dl{display:grid;grid-template-columns:130px minmax(0,1fr);gap:4px 10px;font-size:12px}dt{color:#607189}dd{margin:0;overflow-wrap:anywhere}nav{display:flex;gap:8px 14px;flex-wrap:wrap;font-size:13px}a{color:#24599e}footer{margin-top:28px;color:#607189;font-size:13px}@media(max-width:600px){main{padding:16px}.task{padding:16px}h1{font-size:25px}}</style></head>
<body><main><h1>ClawSpine × DSH × GR00T：十任务证据报告</h1><section class="banner"><strong>${html(statusText(gallery))}</strong>
<p>固定分母 10；要求至少 7/10 严格成功及全部 10 个任务的 DSH、第一人称和第三人称视频。在线成功数不是独立物理/视频审计结论。</p>
<p>成绩文件报告的在线成功：${summary?.successes ?? "未报告"}/10 · preliminaryOnlineAcceptance=${summary?.preliminaryOnlineAcceptance ?? "未报告"} · 模式：${html(summary?.mode ?? "未报告")}</p>
<p>独立物理回放${summary?.independentPhysicalReplayRequired === false ? "标记无需追加" : "仍需确认"}；逐视频视觉审计${summary?.independentVideoAuditRequired === false ? "标记无需追加" : "仍需确认"}。本报告不修改成绩、不补造缺失证据。</p>
${summary?.runnerFailure ? `<p class="failure">Runner：${html(summary.runnerFailure)}</p>` : ""}
<p class="meta">Suite ${html(gallery.suiteId)}<br>冻结清单 SHA-256：${html(gallery.suiteSha256)}</p>
<nav><a href="task-suite.json">冻结任务集</a>${summary ? '<a href="suite-result.json">原始总成绩 JSON</a>' : ""}</nav></section>
<div class="framework">${diagram}</div><div class="grid">${cards}</div>
<footer>范围：一个预训练双手搬箱任务族；不是十种通用技能。CPU PhysX、GPU RTX 渲染与真实 GR00T 推理。学习型意图 Safety Kernel 未实现。原生 API 输入与人工浏览器输入分开标记。私有 run.json、认证 URL、API key 不在本报告中。</footer></main></body></html>\n`;
}
export function renderGalleryMarkdown(gallery, diagramName) {
  const lines = ["# ClawSpine 移动操作：十任务证据目录", "", statusText(gallery), "",
    `固定分母 10；至少 7/10 严格成功，全部 10 份三视图视频。成绩文件报告在线成功数：${gallery.summary?.successes ?? "未报告"}/10。在线检查不替代独立物理回放及逐视频视觉审计。`, "",
    `Suite：${md(gallery.suiteId)}；冻结清单 SHA-256：${gallery.suiteSha256}`, "",
    `![项目框架](${diagramName})`, "", "[冻结任务集](task-suite.json)", ""];
  if (gallery.summary) lines.push("[原始总成绩](suite-result.json)", "");
  for (const task of gallery.tasks) {
    lines.push(`## ${task.taskId} · ${labels[task.status]}`, "", `seed ${task.seed} · ${md(task.scenario)} · ${md(task.submissionMethod)}`, "",
      `指令：${md(task.instruction)}`, "", task.video ? `[DSH 窗口视频文件](${task.video.href})` : "视频缺失 / 尚未录制，不能视为已交付。", "",
      task.recordingAttested ? "录制器标记真实窗口录制已完成；仍需视觉核验。" : "录制来源或完成证据尚未核验。", "",
      `声明视图：${task.declaredViews.join(" / ") || "未报告"}；${task.perTaskVisualAuditPending ? "逐视频视觉审计未确认完成" : "结果记录标记视觉审计已完成"}。`, "",
      `VLA 查询数：${task.queryCount ?? "未报告"}；Mission：${md(task.missionRunId || "未报告")}；episode：${md(task.episodeId || "未报告")}`, "");
    if (task.failure) lines.push(`失败原因：${md(task.failure)}`, "");
    lines.push(task.artifacts.map((file) => `[${file.label}](${file.href})`).join(" · ") || "尚无本例结果文件。", "");
  }
  lines.push("范围：一个预训练移动搬箱任务族；CPU PhysX、GPU RTX 与真实 GR00T 推理。学习型意图 Safety Kernel 未实现。报告只展示既存文件，不生成验收结论。", "");
  return lines.join("\n");
}

export async function writeOfflineGallery({ scoringDir, basename = "report" }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u.test(basename)) throw new Error("Invalid fresh report basename");
  const gallery = await loadGallery(scoringDir);
  const diagram = await readFile(sourceDiagram, "utf8");
  const diagramName = `${basename}-framework.svg`;
  const outputs = [[`${basename}.html`, renderGalleryHtml(gallery, diagram)],
    [`${basename}.md`, renderGalleryMarkdown(gallery, diagramName)], [diagramName, diagram]];
  for (const [name] of outputs) if (await existingFile(gallery.root, name)) throw new Error("Report already exists; use a fresh basename instead of overwriting");
  for (const [name, body] of outputs) await writeFile(join(gallery.root, name), body, { flag: "wx", mode: 0o600 });
  return { htmlPath: join(gallery.root, `${basename}.html`), markdownPath: join(gallery.root, `${basename}.md`),
    diagramPath: join(gallery.root, diagramName), taskSlots: 10, sourceAcceptance: gallery.summary?.accepted ?? null,
    reportIsAcceptanceEvaluator: false };
}

async function main() {
  const options = {};
  const names = { "--scoring-dir": "scoringDir", "--basename": "basename" };
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = names[process.argv[index]], value = process.argv[index + 1];
    if (!name || !value || value.startsWith("--") || options[name] !== undefined) throw new Error("Use --scoring-dir ABSOLUTE_PATH [--basename fresh-report-name]");
    options[name] = value;
  }
  if (!options.scoringDir) throw new Error("--scoring-dir is required");
  process.stdout.write(`${JSON.stringify(await writeOfflineGallery(options), null, 2)}\n`);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => { process.stderr.write("Could not generate scoped offline report; verify frozen suite, artifact identities and a fresh output basename.\n"); process.exitCode = 1; });
}
