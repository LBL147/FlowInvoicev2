// S09 独占新批，主流程经真实页面操作。直接写库仅用于装载脱敏旧单。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

module.exports = async function detail({
  page, context, directory, manifest, results, login, logout, employee, menu, text, button,
  checkStatus, shot, passed, get, submit, selectAdvance, stage, closeResult, restart,
}) {
  const files = manifest.tickets.map((t) => path.join(directory, "tickets", t.file));
  const dbPath = path.join(directory, "flowinvoice.db");
  const dialog = page.getByRole("dialog");
  const header = page.locator(".detail-heading");
  const progress = page.locator(".approval-timeline");
  const preview = page.locator(".ticket-preview");
  const tickets = page.locator(".ticket-list button");
  const approve = button(/批\s*准/);
  const confirm = button("确认模拟打款");
  const input = dialog.locator("textarea");
  const api = (id) => "/api/requests/" + id;
  const row = (id, target = page) => target.getByRole("row").filter({ hasText: id });
  const open = async (id) => {
    await row(id).getByRole("button").click();
    await dialog.locator(".detail-heading").filter({ hasText: id }).waitFor();
    await dialog.locator(".ant-modal-close").click({ trial: true });
  };
  const center = (node) => node.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const read = async (url) => {
    const res = await get(url);
    assert.equal(res.status(), 200);
    return res.json();
  };
  async function send(upload) {
    await menu("提交报销").click();
    await page.locator('input[type="file"]').setInputFiles(upload);
    await selectAdvance();
    assert.match(await page.locator(".ant-select-selection-item").innerText(), /¥1,800.00/);
    const result = await (await checkStatus("/api/reimburse", 200, submit)).json();
    await header.filter({ hasText: result.request_id }).waitFor();
    return result;
  }
  // 业务：同时确认可点击、视口可见、滚动区未横向溢出。
  async function reachable(locator) {
    await locator.click({ trial: true });
    assert.ok(await locator.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const middle = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const body = document.querySelector(".ant-modal-body");
      return node.contains(middle) && rect.bottom <= innerHeight && body.scrollWidth <= body.clientWidth;
    }));
  }
  async function sizes(control, name) {
    for (const [width, height] of [[1920, 1080], [390, 844], [1366, 768]]) {
      stage(name + " " + width);
      await page.setViewportSize({ width, height });
      await reachable(dialog.locator('[data-rule="T01"] button').first());
      await reachable(control);
      await shot(width + "x" + height + "-" + name);
    }
  }
  // 作用：同一事件循环触发两次，确认最终列表刷新后只发出一次写请求。
  async function twice(url, control, id) {
    let count = 0;
    const record = (req) => { if (new URL(req.url()).pathname === url && req.method() === "POST") count++; };
    page.on("request", record);
    await reachable(control);
    // 作用：短暂挂起首个真实写请求，连点时须展示处理中，取证后放行一次。
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    await page.route("**" + url, async route => { await gate; await route.continue(); }, { times: 1 });
    const response = await checkStatus(url, 200, async () => {
      try {
        await control.evaluate((el) => { el.click(); el.click(); });
        await page.locator('.decision [aria-busy="true"] [role=status]').waitFor();
        await shot("C05-busy-" + (url.endsWith("/pay") ? "pay" : (await header.innerText()).includes("李四") ? "review" : "leader"));
      } finally {
        resume();
      }
    });
    await button("关闭详情").waitFor();
    await row(id).waitFor({ state: "hidden" });
    assert.equal(count, 1);
    page.off("request", record);
    return response.json();
  }
  function ledger(id) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const state = JSON.parse(db.prepare("SELECT state_json FROM requests WHERE request_id=?").get(id).state_json);
    const entries = db.prepare("SELECT amount FROM advance_reservations WHERE request_id=? AND app_id=?")
      .all(id, manifest.app_id).map((r) => r.amount);
    db.close();
    return { entries, actions: state.approval_records.map((r) => r.decision), paidBy: state.payment?.actor ?? null };
  }

  stage("B01 上传与引用");
  const main = await send(files);
  const id = main.request_id;
  const url = api(id);
  assert.deepEqual([main.tickets.length, main.rejected.length, main.total_amount, main.risk_report.review_count], [3, 1, 2000, 2]);
  assert.equal(main.advance_application.app_id, manifest.app_id);
  assert.match(await header.innerText(), /李四/);
  assert.equal(await tickets.count(), 4);
  for (let i = 0; i < 4; i++) {
    const ticket = tickets.nth(i);
    assert.ok((await ticket.innerText()).includes(manifest.tickets[i].file));
    await ticket.click();
    await preview.filter({ hasText: manifest.tickets[i].invoice_no }).waitFor();
    assert.equal(await ticket.getAttribute("aria-pressed"), "true");
  }
  assert.match(await preview.innerText(), /H01/);
  assert.ok(!(await preview.innerText()).includes(manifest.history_request_id));
  await button("预览原件").click();
  await preview.locator("pre").filter({ hasText: manifest.tickets[3].invoice_no }).waitFor();
  await shot("B01-rejected");
  await button("T01 第 3 张").click();
  assert.equal(await preview.locator("pre").count(), 0);
  const hotel = page.locator('[data-rule="T01"]');
  for (const value of ["450.00", "300.00", "150.00", "1 晚", "特批"]) assert.ok((await hotel.innerText()).includes(value));
  assert.match(await preview.innerText(), /明细 1/);
  await hotel.getByRole("button", { name: /3.2 住宿费限额/ }).click();
  const clause = page.locator('[data-clause="差旅费:3.2 住宿费限额"]');
  assert.ok(await clause.evaluate((el) => el === document.activeElement));
  await shot("B01-clause");
  await clause.getByRole("button", { name: "回看第 3 张" }).click();
  assert.equal(await tickets.nth(2).getAttribute("aria-pressed"), "true");
  assert.ok(await preview.evaluate((el) => el === document.activeElement));
  await shot("B01-hotel");
  passed("B01 四票原序，拒收原件、住宿明细与 T01 条款双向定位");

  stage("全部拒收");
  await menu("我的报销").click();
  const rejected = await send([files[0], files[3]]);
  assert.deepEqual([rejected.status, rejected.rejected.length, rejected.risk_report], ["returned", 2, null]);
  assert.match(await header.innerText(), /¥0.00/);
  assert.match(await progress.innerText(), /入审前退回/);
  assert.equal(await progress.locator("[data-decision]").count(), 0);
  for (let i = 0; i < 2; i++) {
    await tickets.nth(i).click();
    assert.match(await preview.innerText(), /H01/);
  }
  await shot("all-rejected");
  passed("两张重复票全拒收，逐张原因、有效额零、入审前退回无审批记录");

  stage("C03 拒收票夹在中间");
  await menu("我的报销").click();
  const source = fs.readFileSync(files[0], "utf8");
  const extra = [1, 2, 3].map((n) => ({
    name: "S09-" + n + ".txt", mimeType: "text/plain", buffer: n === 2 ? fs.readFileSync(files[3])
      : Buffer.from(source.replace(manifest.tickets[0].invoice_no, "S09-" + n).replace("528.50", "1250.00")),
  }));
  const large = await send(extra);
  const voidId = large.request_id;
  assert.deepEqual(large.tickets.map((t) => t.upload_index), [1, 3]);
  assert.equal(large.total_amount, 2500);
  assert.match(await tickets.nth(1).innerText(), /拒收/);
  await tickets.nth(2).click();
  assert.match(await preview.innerText(), /S09-3/);
  await shot("middle-rejected");
  await logout();

  stage("C04 重启");
  await login("2001", ["审批中心"]);
  await open(id);
  const before = await read(url);
  await shot("C04-before");
  results.restart = await restart();
  assert.notEqual(results.restart.before, results.restart.after);
  await checkStatus("/api/auth/me", 200, () => page.reload());
  await button("进入审批中心").click();
  await open(id);
  const after = await read(url);
  for (const field of ["request_id", "current_step", "approval_chain", "approval_records", "allowed_actions", "risk_report"]) {
    assert.deepEqual(after[field], before[field]);
  }
  assert.equal(after.current_step, "review");
  await button("预览原件").click();
  const xml = preview.locator("pre");
  await xml.waitFor();
  assert.equal((await xml.textContent()).replaceAll("\r", ""), fs.readFileSync(files[2], "utf8").replaceAll("\r", ""));
  await center(xml);
  await shot("C04-after");
  await button("收起预览").click();
  passed("C04 服务换进程，原登录恢复李四同一节点，XML 原件逐字核对");

  const manager = "住宿超 150，预算超 200，已核实出差事由";
  const leader = "同意两项特批，按有效票面批准 2,000 元";
  await sizes(approve, "review");
  for (const [actor, comment] of [["2001", manager], ["4001", leader]]) {
    stage("C01/C05 " + actor);
    if (actor === "4001") {
      await login(actor, ["审批中心"]);
      await open(id);
      assert.match(await header.innerText(), /孙七/);
      assert.ok((await progress.innerText()).includes(manager));
      assert.equal(await button(/退\s*回/).count(), 0);
    }
    await input.fill("   ");
    await checkStatus(url + "/decide", 400, () => approve.click());
    await dialog.getByText(/批准前请填写审批意见/).waitFor();
    await input.fill(comment);
    // 作用：让另一个真实标签页保留旧操作，再核对服务端拒绝及前端重新取单。
    let sibling;
    if (actor === "2001") {
      sibling = await context.newPage();
      sibling.setDefaultTimeout(9000);
      await sibling.goto(page.url());
      await sibling.getByRole("button", { name: /进入审批中心/ }).click();
      await row(id, sibling).getByRole("button").click();
      await sibling.locator("textarea").fill("另一窗口的过期复核");
      await page.bringToFront();
    }
    const result = await twice(url + "/decide", approve, id);
    assert.equal(result.decision.actor, actor);
    if (sibling) {
      const [stale] = await Promise.all([
        sibling.waitForResponse((r) => r.url().endsWith(url + "/decide")),
        sibling.getByRole("button", { name: /批\s*准/ }).click(),
      ]);
      assert.equal(stale.status(), 403);
      await sibling.locator(".detail-heading").filter({ hasText: "孙七" }).waitFor();
      await sibling.getByText(/操作被拒绝/).waitFor();
      assert.equal(await sibling.locator("textarea").count(), 0);
      await shot("C05-stale", sibling);
      await sibling.close();
      passed("旧标签再次复核被拒，重读后显示孙七且不可操作");
    }
    await progress.filter({ hasText: comment }).waitFor();
    await center(progress);
    await shot("C01-" + actor);
    assert.equal(await input.count(), 0);
    await closeResult();
    results[actor] = ledger(id);
    assert.deepEqual(results[actor].entries, actor === "2001" ? [] : [2000]);
    passed(actor + " 空白被拦，连点仅一请求，处理后队列移除且意见可查");

    stage("C03 " + actor);
    await open(voidId);
    if (actor === "2001") {
      await input.fill("核对大额申请，请终审");
      await checkStatus(api(voidId) + "/decide", 200, () => approve.click());
    } else {
      const cancel = button(/作\s*废/);
      await cancel.click();
      await text("请填写作废原因").waitFor();
      await input.fill("行程无法核实，终审作废");
      const res = await checkStatus(api(voidId) + "/decide", 200, () => cancel.click());
      assert.equal((await res.json()).status, "voided");
      await progress.locator('[data-decision="void"]').waitFor();
      await center(progress);
      await shot("C03-void");
      results.voided = ledger(voidId);
      assert.deepEqual(results.voided, { entries: [], actions: ["approve", "void"], paidBy: null });
    }
    await closeResult();
    await logout();
  }
  await login("3001", ["出纳端"]);
  stage("C03/C05 出纳");
  assert.equal((await get(api(voidId))).status(), 404);
  const todo = await read("/api/requests?status=approved");
  assert.deepEqual(todo.map((r) => r.request_id), [id]);
  await open(id);
  assert.equal(await dialog.getByRole("link", { name: /查看原件/ }).count(), 0);
  assert.equal(await button("预览原件").count(), 0);
  await text("当前账号无原件查看权限").waitFor();
  assert.equal((await get(url + "/originals/" + encodeURIComponent(main.tickets[2].invoice_input.object_key))).status(), 404);
  await sizes(confirm, "cashier");
  // 业务：另一个标签页不发起操作，轮询也须撤下已失效的打款按钮。
  const watcher = await context.newPage();
  watcher.setDefaultTimeout(12000);
  await watcher.goto(page.url());
  await watcher.getByRole("button", { name: /进入出纳端/ }).click();
  await row(id, watcher).getByRole("button").click();
  await watcher.getByRole("button", { name: "确认模拟打款" }).waitFor();
  await page.bringToFront();
  await input.fill("模拟付款核对完毕");
  const paid = await twice(url + "/pay", confirm, id);
  assert.equal(paid.status, "paid");
  await progress.filter({ hasText: "模拟付款核对完毕" }).waitFor();
  assert.equal(await progress.locator('[data-decision="pay"]').count(), 1);
  await center(progress);
  await shot("C05-payment");
  await watcher.locator(".detail-heading").filter({ hasText: "已记录模拟付款" }).waitFor();
  assert.equal(await watcher.locator("textarea").count(), 0);
  await shot("C05-refresh", watcher);
  await watcher.close();
  passed("另一标签页轮询后自动转已打款只读详情");
  await closeResult();
  await page.getByText(/已打款（2）/).click();
  await open(id);
  assert.equal(await confirm.count(), 0);
  results.paid = ledger(id);
  assert.deepEqual(results.paid, { entries: [2000], actions: ["approve", "approve", "pay"], paidBy: "3001" });
  await closeResult();
  passed("作废无付款入口，出纳缺原件权，连点仅一次付款，SQLite 一次占用");
  await logout();

  stage("D04 脱敏样本");
  const legacy = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/legacy_paid.json"), "utf8"));
  const legacyId = "S09-LEGACY-PAID-" + "0123456789".repeat(5);
  Object.assign(legacy, { request_id: legacyId, process_status: "paid", invoice_input: legacy.tickets[0].invoice_input });
  const fixture = new DatabaseSync(dbPath);
  fixture.prepare("INSERT INTO requests(request_id,state_json,status,current_step,created_at,updated_at) VALUES (?,?,'paid','done',?,?)")
    .run(legacyId, JSON.stringify(legacy), manifest.date, manifest.date);
  fixture.close();

  await login("1001", employee);
  await menu("我的报销").click();
  await open(legacyId);
  const historic = await read(api(legacyId));
  assert.equal(historic.risk_report, null);
  assert.equal(historic.summary, legacy.summary);
  await text("旧版单据，仅保留原检查结果").waitFor();
  assert.equal(await page.locator(".rule-list").count(), 0);
  assert.match(await header.innerText(), /528.50/);
  const summary = dialog.locator(".ant-card").filter({ hasText: "审核总结" });
  assert.ok((await summary.innerText()).includes(legacy.summary));
  await shot("D04-legacy");
  await page.setViewportSize({ width: 390, height: 844 });
  await header.filter({ hasText: legacyId }).waitFor();
  assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetHeight < innerHeight / 3));
  await shot("D04-long-id");
  await page.setViewportSize({ width: 1366, height: 768 });
  await button("预览原件").click();
  await preview.getByText("发票原件不存在").waitFor();
  await shot("D04-missing");
  await center(summary);
  await shot("D04-summary");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  passed("D04 本批旧单 528.50 元，历史摘要逐字一致，无新报告");

  stage("C03/C05 本人复查");
  await open(voidId);
  await dialog.getByText("行程无法核实，终审作废", { exact: true }).first().waitFor();
  assert.equal(await button("补正重提").count(), 0);
  await shot("C03-reason");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await open(id);
  await progress.filter({ hasText: manager }).filter({ hasText: leader }).filter({ hasText: "模拟付款核对完毕" }).waitFor();
  await center(progress);
  await shot("C05-employee");
  const app = (await read("/api/advances")).find((a) => a.app_id === manifest.app_id);
  assert.deepEqual([app.reserved_amount, app.remaining_amount], [2000, -200]);
  results.cases = { id, voidId, legacyId, allRejected: rejected.request_id, remaining: app.remaining_amount };
  passed("员工回查作废原因、两级意见和模拟付款，实际余额 -200");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await logout();
};
