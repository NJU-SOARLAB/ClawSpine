import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

/** Real native browser workflow; defaults to the portable fake-G1 fixture. */
export async function verifyDshBrowser({ webUrl, artifactDir, platformKind = "fake" }) {
  assert.ok(["fake", "isaac"].includes(platformKind));
  const executablePath = process.env.CLAWSPINE_BROWSER_EXECUTABLE
    ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
      .find(existsSync);
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const pageErrors = [];
  const consoleErrors = [];
  const httpErrors = [];
  const missionOperations = () => {
    try { return JSON.parse(readFileSync(join(artifactDir, "mission-store.json"), "utf8")).operations; }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  };
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) httpErrors.push({
      method: response.request().method(), path: new URL(response.url()).pathname, status: response.status(),
    });
  });
  try {
    await page.goto(webUrl, { waitUntil: "domcontentloaded" });
    const welcome = page.getByRole("button", { name: /^(Continue|继续)$/u });
    await welcome.waitFor({ state: "visible", timeout: 5_000 }).then(() => welcome.click()).catch(() => {});
    const robots = page.locator('[aria-label="ClawSpine robots and Agents"]');
    await robots.waitFor({ state: "visible" });
    const openAgent = async (name) => {
      await robots.getByRole("button", { name, exact: true }).click();
      await page.locator('[role="textbox"][contenteditable="true"]').waitFor({ state: "visible" });
      assert.equal(await page.locator('[role="textbox"][contenteditable="true"]').count(), 1,
        "one native editor must own the selected Agent, including its first message");
    };
    await openAgent("Mission Operator");
    assert.equal(await page.getByText("Choose a workspace to start", { exact: true }).count(), 0);
    await page.locator('[data-clawspine-managed-model="true"]').waitFor({ state: "visible" });
    await page.getByRole("heading", { name: "G1 Robot Dashboard", exact: true }).waitFor();
    const split = page.locator('[data-clawspine-dashboard-mode="split"]');
    await until(async () => {
      const box = await split.boundingBox();
      return box !== null && box.width >= 280 && box.x >= 500 && box.x + box.width <= 1601;
    }, "robot Dashboard must actually occupy the visible right split, not sit outside the viewport");
    if (platformKind === "isaac") {
      const modelTile = page.locator('[data-clawspine-robot-tile]');
      await modelTile.getByText("MODEL", { exact: true }).waitFor({ state: "visible" });
      await modelTile.getByText(/29\/29 joints driven/u).waitFor({ state: "visible" });
    }
    await page.screenshot({ path: join(artifactDir, "dsh-native-first-message.png"), fullPage: true });

    // A real browser submission drives Operator -> Mission -> HR, through the
    // upstream input machine; the fake platform is selected only by this smoke.
    const command = "执行任务：导航 x=0.1 y=0 turn=5";
    const beforeMission = missionOperations().length;
    let completedRunId;
    await page.locator('[role="textbox"][contenteditable="true"]').fill(command);
    await page.getByRole("button", { name: /^(Send message|发送消息)$/u }).click();
    await page.getByText(/^submit_mission(?:\s|$)/u).first().waitFor();
    await until(async () => {
      try {
        const operations = missionOperations().slice(beforeMission);
        const started = operations.find((entry) => entry.kind === "create"
          && entry.input.payload.objective === "导航 x=0.1 y=0 turn=5");
        completedRunId = started?.input.missionRunId;
        return completedRunId !== undefined && operations.some((entry) => entry.kind === "update"
          && entry.input.missionRunId === completedRunId && entry.input.state === "completed");
      } catch { return false; }
    }, "browser Mission must reach a real durable completed terminal");
    await page.getByRole("tab", { name: /^(Trajectory|轨迹)$/u }).click();
    await page.getByText("submit_mission", { exact: false }).first().waitFor();
    await page.screenshot({ path: join(artifactDir, "dsh-native-trajectory.png"), fullPage: true });

    // The fake controller advances faster than real time. Isaac needs only a
    // short bounded goal to exercise native Stop during an outstanding Mission.
    const stopObjective = platformKind === "isaac"
      ? "导航 x=0.5 y=0 turn=30" : "导航 x=2 y=2 turn=180";
    const beforeStop = missionOperations().length;
    let stoppedRunId;
    await page.getByRole("tab", { name: /^(Chat|聊天|对话)$/u }).click();
    await page.locator('[role="textbox"][contenteditable="true"]').fill(`执行任务：${stopObjective}`);
    await page.getByRole("button", { name: /^(Send message|发送消息)$/u }).click();
    await page.getByText(`submit_mission · ${stopObjective}`, { exact: false }).first().waitFor();
    await until(async () => {
      const created = missionOperations().slice(beforeStop).find((entry) => entry.kind === "create"
        && entry.input.payload.objective === stopObjective);
      stoppedRunId = created?.input.missionRunId;
      return stoppedRunId !== undefined;
    }, "the new cancellation test Mission must be admitted before Stop");
    await page.getByRole("button", { name: /^(Stop generating|停止生成)$/u }).click();
    await page.getByRole("button", { name: /^(Send message|发送消息)$/u }).waitFor({ state: "visible" });
    await until(async () => {
      return missionOperations().slice(beforeStop).some((entry) => entry.kind === "update"
        && entry.input.missionRunId === stoppedRunId && entry.input.state === "failed");
    }, "native Stop must settle the outstanding durable Mission");
    await page.getByText("No held actuator resources", { exact: true }).waitFor();

    // Opening an internal HR must expose the same native editor without
    // creating a code workspace or a second chat implementation.
    await openAgent("Mission Agent");
    await page.getByRole("tab", { name: /^(Chat|聊天|对话)$/u }).click();
    await page.locator('[role="textbox"][contenteditable="true"]').fill("当前任务状态如何？");
    await page.getByRole("button", { name: /^(Send message|发送消息)$/u }).click();
    await page.getByText(/Mission Agent 咨询模式/u).first().waitFor();

    await page.getByRole("button", { name: "Close split Dashboard", exact: true }).click();
    await until(async () => !await page.getByRole("heading", { name: "G1 Robot Dashboard", exact: true }).isVisible(),
      "closing the robot split must release its native Details seat");
    await openAgent("Navigation HR");
    assert.equal(await page.getByRole("heading", { name: "G1 Robot Dashboard", exact: true }).count(), 0,
      "a deliberate close must survive background session-list updates and robot switching");

    assert.deepEqual([...new Set(pageErrors.map((error) => error.split("\n")[0]))], [], "browser runtime errors");
    writeFileSync(join(artifactDir, "browser-result.json"), JSON.stringify({
      ok: true,
      platformKind,
      browser: await browser.version(),
      firstMessage: "native",
      missionSubmission: command,
      completedRunId,
      stoppedRunId,
      trajectory: true,
      nativeStop: true,
      advisory: true,
      splitCloseRespected: true,
      pageErrors,
      consoleErrors,
    }, null, 2));
  } catch (error) {
    await page.screenshot({ path: join(artifactDir, "browser-failure.png"), fullPage: true }).catch(() => {});
    writeFileSync(join(artifactDir, "browser-failure.json"), JSON.stringify({
      error: String(error), pageErrors, consoleErrors, httpErrors,
      body: await page.locator("body").innerText().catch(() => "unavailable"),
      controls: await page.locator('button,[role="tab"]').evaluateAll((nodes) => nodes.map((node) => ({
        text: node.textContent, role: node.getAttribute("role"), label: node.getAttribute("aria-label"),
      }))).catch(() => []),
    }, null, 2));
    throw error;
  } finally {
    await context.close();
    await browser.close();
  }
}

async function until(predicate, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}
