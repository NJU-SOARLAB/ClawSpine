import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadGallery, renderGalleryHtml, renderGalleryMarkdown, writeOfflineGallery } from "../scripts/arena/render-report.mjs";
import { readTaskSuite } from "../scripts/arena/task-suite.mjs";

const privateValue = "PRIVATE_RUN_TOKEN_AND_REQUEST_HEADER";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "clawspine-gallery-fixture-"));
  const source = readTaskSuite();
  await writeFile(join(root, "task-suite.json"), source.bytes);
  await writeFile(join(root, "run.json"), JSON.stringify({ webUrl: privateValue, apiKey: privateValue }));
  return { root, suite: source.suite, sha256: source.sha256 };
}
async function record(value, index, patch = {}) {
  const task = value.suite.tasks[index];
  const directory = join(value.root, task.taskId);
  await mkdir(directory, { recursive: true });
  const output = { schema: "clawspine.arena-task-attempt.v1", taskId: task.taskId, seed: task.seed,
    scenario: task.scenario, instruction: task.instruction, status: "failed", failure: "Fixture-only failure",
    submissionMethod: "native-session-prompt-http", videoViews: [], apiKey: privateValue,
    nativeSubmission: { requestHeader: privateValue }, ...patch };
  await writeFile(join(directory, "task-result.json"), JSON.stringify(output));
  return directory;
}
async function summary(value, patch = {}) {
  await writeFile(join(value.root, "suite-result.json"), JSON.stringify({ schema: "clawspine.arena-task-suite-result.v1",
    suiteId: value.suite.suiteId, suiteSha256: value.sha256, plannedTrials: 10, mode: "scored", accepted: false,
    successes: 7, preliminaryOnlineAcceptance: true, independentPhysicalReplayRequired: true,
    independentVideoAuditRequired: true, apiKey: privateValue, ...patch }));
}
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>Test-only diagram</title></svg>';

test("missing results remain ten explicit missing slots, not invented failures/successes", async () => {
  const value = await fixture();
  const gallery = await loadGallery(value.root);
  assert.equal(gallery.tasks.length, 10);
  assert.equal(gallery.summary, null);
  assert.ok(gallery.tasks.every((task) => task.status === "not-run" && task.video === null));
  const page = renderGalleryHtml(gallery, svg);
  assert.equal((page.match(/<section class="task"/gu) ?? []).length, 10);
  assert.ok(page.includes("尚无正式总成绩"));
  assert.ok(!page.includes(privateValue));
  assert.ok(!page.includes("<video "));
});

test("online threshold success never upgrades accepted=false or fills missing video evidence", async () => {
  const value = await fixture(); await summary(value);
  await record(value, 0, { status: "completed", failure: "", vlaQueries: 21 });
  const gallery = await loadGallery(value.root);
  assert.equal(gallery.summary.accepted, false);
  assert.equal(gallery.summary.preliminaryOnlineAcceptance, true);
  const page = renderGalleryHtml(gallery, svg);
  assert.ok(page.includes("尚未最终验收通过（accepted=false）"));
  assert.ok(page.includes("7/10"));
  assert.ok(page.includes("未找到本例真实窗口视频"));
  assert.ok(!page.includes(privateValue));
});

test("failed tasks retain existing scoped videos and evidence but never imply visual audit", async () => {
  const value = await fixture();
  const directory = await record(value, 2, { failure: "Measured release incomplete", videoViews: ["dsh", "first-person", "third-person"] });
  await mkdir(join(directory, "recording"));
  await writeFile(join(directory, "recording", "dsh-live.mp4"), "TEST FIXTURE BYTES, NOT A REAL RECORDING");
  await writeFile(join(directory, "physical-last-observed.json"), "{}");
  const gallery = await loadGallery(value.root);
  assert.equal(gallery.tasks[2].status, "failed");
  assert.equal(gallery.tasks[2].recordingAttested, false);
  assert.equal(gallery.tasks[2].perTaskVisualAuditPending, true);
  assert.equal(gallery.tasks[2].video.href, "arena-task-03/recording/dsh-live.mp4");
  const page = renderGalleryHtml(gallery, svg);
  assert.ok(page.includes("Measured release incomplete"));
  assert.ok(page.includes("录制来源或完成证据尚未核验"));
  assert.ok(page.includes("逐视频视觉审计未确认完成"));
});

test("JSON text is escaped and arbitrary record-provided artifact URLs are ignored", async () => {
  const value = await fixture();
  await record(value, 0, { failure: '<script>alert("x")</script> [unsafe](javascript:alert(1))',
    missionRunId: '"><img src=x onerror=alert(1)>', recording: { recordingPath: "https://remote.example/video" },
    artifacts: { secret: "/home/user/.ssh/id_rsa" } });
  const gallery = await loadGallery(value.root);
  const page = renderGalleryHtml(gallery, svg);
  assert.ok(!page.includes('<script>alert("x")'));
  assert.ok(page.includes("&lt;script&gt;"));
  assert.ok(!page.includes("remote.example"));
  assert.ok(!page.includes("id_rsa"));
  const markdown = renderGalleryMarkdown(gallery, "report-framework.svg");
  assert.ok(markdown.includes("\\[unsafe\\]"));
  assert.ok(!markdown.includes("<script>"));
  assert.throws(() => renderGalleryHtml(gallery, "<svg><script>alert(1)</script></svg>"), /passive SVG/);
});

test("rejects foreign suite/slot identities and symlink artifact escapes", async () => {
  const value = await fixture(); await summary(value, { suiteSha256: "b".repeat(64) });
  await assert.rejects(loadGallery(value.root), /fixed scored suite/);
  await summary(value);
  const directory = await record(value, 0, { taskId: "arena-task-02" });
  await assert.rejects(loadGallery(value.root), /fixed slot/);
  await record(value, 0);
  await symlink(join(value.root, "run.json"), join(directory, "native-receipt.json"));
  await assert.rejects(loadGallery(value.root), /scoped regular file/);
});

test("writes fresh offline HTML/Markdown/SVG without changing source records or acceptance", async () => {
  const value = await fixture(); await summary(value);
  await record(value, 0);
  const before = await readFile(join(value.root, "suite-result.json"), "utf8");
  const result = await writeOfflineGallery({ scoringDir: value.root, basename: "fixture-report" });
  assert.equal(result.taskSlots, 10);
  assert.equal(result.sourceAcceptance, false);
  assert.equal(result.reportIsAcceptanceEvaluator, false);
  assert.equal(await readFile(join(value.root, "suite-result.json"), "utf8"), before);
  assert.ok((await readFile(result.htmlPath, "utf8")).includes("Content-Security-Policy"));
  assert.ok((await readFile(result.markdownPath, "utf8")).includes("fixture-report-framework.svg"));
  await assert.rejects(writeOfflineGallery({ scoringDir: value.root, basename: "fixture-report" }), /already exists/);
  await assert.rejects(writeOfflineGallery({ scoringDir: value.root, basename: "../outside" }), /basename/);
  await assert.rejects(loadGallery("relative/directory"), /absolute/);
});
