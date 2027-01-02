// D01：按当前身份核对真实审批、付款、台账和看板。只保存模拟业务字段。
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

module.exports = async function dashboard({
  page, directory, manifest, results, login: signIn, logout, employee, menu, text, button,
  checkStatus, shot, passed, get, submit, selectAdvance, stage, closeResult, show, reports, base,
}) {
  const { app_id, baseline, dashboard_samples: samples, history_request_id: history } = manifest;
  const { previous, cross_month: cross } = samples;
  const { month } = baseline;
  const money = value => "¥" + Number(value).toLocaleString("en-US", { minimumFractionDigits: 2 });
  const cents = value => Number(value.replace(".", ""));
  const sum = rows => rows.reduce((total, row) => total + cents(row.amount), 0);
  const login = async (...args) => { page = await signIn(...args); };
  const rows = () => page.locator(".dashboard-details .ant-table-row");
  const overview = "/api/dashboard/overview";
  const details = "/api/dashboard/details";
  const home = () => button("财务看板").click();
  const mobile = page.viewportSize().width === 390;
  // 作用：窄屏实际触摸前检查整个按钮和五个命中点，防止吸顶栏或浮层挡住部分区域。
  async function activate(control) {
    if (!mobile || !reports || page.viewportSize().width !== 390) return control.click();
    await control.tap({ trial: true });
    assert.ok(await control.evaluate(el => {
      const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
      return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight &&
        [[.5,.5],[.1,.2],[.9,.2],[.1,.8],[.9,.8]].every(([x,y]) =>
          el.contains(document.elementFromPoint(left + x * width, top + y * height)));
    }), await control.innerText());
    await control.tap();
  }
  async function navigate(name) {
    if (mobile) await button("打开菜单").click();
    await menu(name).click();
    if (mobile) await page.locator(".nav-drawer").waitFor({ state: "hidden" });
  }
  const nav = () => navigate("财务看板");
  const refresh = () => button("刷新看板").click();
  const top = () => page.evaluate(() => window.scrollTo(0, 0));
  const cashier = () => login("3001", ["出纳端"], true, true);
  const mainPath = () => "/api/requests/" + results.request_id;
  results.stages = [];
  results.samples = samples;
  results.app_id = app_id;

  // 业务：隔离批次单独保存真实下载，核对依据只取同一次看板结果，不读取导出接口回填。
  const exportPath = "/api/dashboard/export";
  if (reports) results.reports = {};
  async function download(name, data) {
    if (!reports) return;
    stage("报表 " + name);
    for (const [format, label] of [["xlsx", "Excel"], ["pdf", "PDF"]]) {
      const [file, res] = await Promise.all([
        page.waitForEvent("download"),
        checkStatus(exportPath, 200, () => activate(button((data.metric ? "明细 " : "汇总 ") + label))),
      ]);
      assert.equal(res.headers()["cache-control"], "no-store");
      assert.ok(file.suggestedFilename().includes(data.month) && file.suggestedFilename().endsWith("." + format));
      await file.saveAs(path.join(directory, name + "." + format));
    }
    results.reports[name] = data;
  }
  async function denied(actor, metrics) {
    if (!reports) return;
    const me = await (await get("/api/auth/me")).json();
    assert.equal(me.employee_id, actor);
    for (const metric of metrics) for (const format of ["xlsx", "pdf"]) {
      const res = await page.request.post(base + exportPath, { data: { month, metric, format },
        headers: { "X-CSRF-Token": me.csrf_token } });
      assert.equal(res.status(), 403);
      assert.ok(!res.headers()["content-disposition"]);
    }
    passed(actor + " 直连越权导出两种格式均拒绝");
  }

  // 作用：只接收本次点击触发的响应；逐项比对页面文本，防止旧筛选或旧页残留。
  async function response(endpoint, action) {
    const [res] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === endpoint), action()]);
    assert.equal(res.status(), 200);
    assert.equal(res.headers()["cache-control"], "no-store");
    return res.json();
  }
  async function table(action, expected, total, ids) {
    const data = await response(details, action);
    for (const [key, value] of Object.entries(expected)) assert.equal(data[key], value, key);
    assert.equal(data.total_amount, total);
    assert.deepEqual(data.items.map(i => i.request_id), ids);
    const summary = page.locator(".dashboard-summary");
    await summary.filter({ hasText: "共 " + data.total + " 单" }).filter({ hasText: money(total) }).waitFor();
    if (!ids.length) await text("当前条件下暂无单据").waitFor();
    for (const item of data.items) {
      await rows().filter({ hasText: item.request_id }).filter({ hasText: money(item.amount) }).waitFor();
    }
    assert.equal(await rows().count(), ids.length);
    return data;
  }
  async function view(action, filters, total, ids) {
    const expected = { scope: "全公司", month, dept: null, expense_group: null, ...filters };
    let data;
    const paid = await table(async () => { data = await response(overview, action); },
      { ...expected, metric: "paid", total: ids.length, page: 1 }, total, ids);
    for (const [key, value] of Object.entries(expected)) assert.equal(data[key], value);
    assert.deepEqual(data.drilldown_metrics, ["approved", "paid"]);
    assert.equal(await page.locator("button.dashboard-metric").count(), 2);
    assert.equal(data.metrics.paid, total);
    assert.equal(data.trend.length, 6);
    assert.deepEqual(data.trend.at(-1), { month: expected.month, amount: total });
    const { in_review, approved, needs_comment } = data.metrics;
    const cards = page.locator(".dashboard-metric strong");
    assert.deepEqual(await cards.allTextContents(), [money(in_review), money(approved), money(total), needs_comment + " 单"]);
    await page.locator(".dashboard-chart svg").first().waitFor();
    const trend = await page.locator(".dashboard-chart").first().getAttribute("aria-label");
    for (const t of data.trend) assert.ok(trend.includes(t.month + " 已付 " + t.amount));
    const categories = page.locator(".dashboard-distribution li");
    assert.equal(await categories.count(), data.categories.length);
    for (const c of data.categories) {
      await categories.filter({ hasText: c.invoice_type }).filter({ hasText: money(c.amount) }).waitFor();
    }
    assert.equal(sum(data.categories), cents(total));
    assert.equal(sum(paid.items), cents(total));
    return { overview: data, paid };
  }
  async function ledger(reserved) {
    const applications = await (await get("/api/advances")).json();
    const app = applications.find(a => a.app_id === app_id);
    assert.deepEqual([app.estimated_amount, app.reserved_amount, app.remaining_amount], [1800, reserved, 1800 - reserved]);
    return { reserved, remaining: app.remaining_amount };
  }

  // 业务：每次均重新进入或刷新同一公司范围，再点两张授权卡核对全量明细。
  async function snapshot(name, action, budget, reviewing, approved, paid) {
    stage(name);
    const ids = [history, cross.request_id].sort().reverse();
    if (paid) ids.unshift(results.request_id);
    const data = await view(action, {}, paid ? "4260.00" : "2260.00", ids);
    const { metrics } = data.overview;
    assert.deepEqual(metrics, { in_review: reviewing ? "2000.00" : "0.00", needs_comment: reviewing ? 1 : 0,
      approved: approved ? "2000.00" : "0.00", paid: paid ? "4260.00" : "2260.00" });
    if (!results.stages.length) assert.deepEqual(data.overview, { ...baseline, as_of: data.overview.as_of });
    await top();
    await shot(name);
    await download(name + "-overview", data.overview);
    const pending = await table(() => button("查看待付款明细").click(),
      { metric: "approved", total: approved ? 1 : 0, page: 1, month }, metrics.approved, approved ? [results.request_id] : []);
    assert.equal(sum(pending.items), cents(metrics.approved));
    if (approved) await shot(name + "-pending");
    if (approved) await download(name + "-pending", pending);
    await table(() => button("查看已付款明细").click(), { metric: "paid", page: 1 }, metrics.paid, ids);
    const delta = Math.max(Math.abs(sum(data.paid.items) - cents(metrics.paid)),
      Math.abs(sum(pending.items) - cents(metrics.approved)), Math.abs(sum(data.overview.categories) - cents(metrics.paid)),
      Math.abs((budget.reserved + budget.remaining - 1800) * 100));
    assert.equal(delta, 0);
    // 业务：每一阶段实查落库金额和执行人，不能用最终余额反推中间状态。
    const db = new (require("node:sqlite").DatabaseSync)(path.join(directory, "flowinvoice.db"), { readOnly: true });
    try {
      const rid = results.request_id;
      const entries = db.prepare("SELECT amount FROM advance_reservations WHERE app_id=?").all(app_id);
      assert.deepEqual(entries.map(r => r.amount), budget.reserved ? [2000] : []);
      if (rid) {
        const { status, state_json } = db.prepare("SELECT status, state_json FROM requests WHERE request_id=?").get(rid);
        assert.equal(status, paid ? "paid" : approved ? "approved" : "in_review");
        const records = db.prepare("SELECT actor, decision FROM approval_records WHERE request_id=? ORDER BY id").all(rid);
        const expected = [["2001", "approve"], ["4001", "approve"], ["3001", "pay"]];
        assert.deepEqual(records.map(r => [r.actor, r.decision]), expected.slice(0, results.stages.length - 1));
        assert.equal(JSON.parse(state_json).payment?.actor, paid ? "3001" : undefined);
      }
    } finally { db.close(); }
    results.stages.push({ name, ...budget, ...data, pending, difference_cents: delta });
    passed(name + " 同范围四卡、六个月、分类、全量已付与待付、预算一致");
  }

  stage("基线和员工权限");
  assert.equal(manifest.reserved_amount, "0.00");
  assert.equal(month, manifest.date.slice(0, 7));
  assert.deepEqual([cross.tickets, cross.records, cross.amount], [3, 3, "2000.00"]);
  assert.equal(cross.created_at.slice(0, 7), previous.payment_time.slice(0, 7));
  assert.equal(cross.payment_time, month + "-01T00:00:00+08:00");
  assert.ok(previous.payment_time.endsWith("23:59:59+08:00"));
  assert.equal((await get(overview)).status(), 403);
  assert.equal((await get(details + "?metric=paid")).status(), 403);
  await denied("1001", [undefined, "paid", "approved"]);
  const initial = await ledger(0);
  await logout();
  await cashier();
  await snapshot("04-baseline", home, initial, false, false, false);
  await logout();
  await login("1001", employee);
  stage("显式关联申请并提交");
  // 作用：只更换窄屏上传时的展示名，票面、日期、票号和金额仍为本批原件。
  const longName = "销售部华东地区客户项目现场交付与验收出差住宿报销凭证-十二月-第一晚-酒店电子发票.xml";
  const files = manifest.tickets.map(t => path.join(directory, "tickets", t.file));
  if (show) await selectAdvance();
  await page.locator('input[type="file"]').setInputFiles(mobile ? files.map((file, i) => ({
    name: i === 2 ? longName : path.basename(file), buffer: fs.readFileSync(file),
    mimeType: i === 2 ? "application/xml" : "text/plain",
  })) : files);
  if (mobile) {
    const item = page.locator(".ant-upload-list-item-name").filter({ hasText: longName });
    await item.scrollIntoViewIfNeeded();
    await shot("05-long-file");
    assert.ok(await item.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  }
  if (!show) await selectAdvance();
  await page.locator(".ant-select-selection-item").filter({ hasText: app_id }).filter({ hasText: "¥1,800.00" }).scrollIntoViewIfNeeded();
  await shot("05-selection");
  const main = await (await checkStatus("/api/reimburse", 200, mobile && reports
    ? () => activate(button(/提交报销，交给/)) : submit)).json();
  const id = results.request_id = main.request_id;
  assert.equal(main.advance_application.app_id, app_id);
  assert.deepEqual(main.tickets.map(t => t.invoice_data.amount), [528.5, 1021.5, 450]);
  assert.deepEqual(main.rejected.map(t => [t.amount, t.category]), [[260, "duplicate_invoice"]]);
  assert.deepEqual([main.total_amount, main.risk_report.review_count, main.current_step], [2000, 2, "review"]);
  assert.deepEqual(main.risk_report.items.filter(i => i.action === "comment_required").map(i => [i.rule_id, i.difference]),
    [["T01", "150.00"], ["BUD01", "200.00"]]);
  if (show) {
    assert.deepEqual(main.approval_chain.map(a => a.id), ["2001", "4001"]);
    results.invoice_amounts = main.tickets.map(t => t.invoice_data.amount);
    results.rejected = main.rejected.map(t => [t.amount, t.category]);
    results.policy = main.policy_version;
  }
  await text("需批注 2 项 · 提示 0 项 · 拒收 1 张").scrollIntoViewIfNeeded();
  await shot("06-tickets");
  stage("选票、两项超额及助手键盘定位");
  const tickets = page.locator(".ticket-list button");
  assert.equal(await tickets.count(), 4);
  if (mobile) assert.ok((await tickets.nth(2).innerText()).includes(longName));
  for (const index of [3, 2, 0]) {
    await tickets.nth(index).click();
    await page.locator(".ticket-preview:focus").filter({ hasText: manifest.tickets[index].invoice_no }).waitFor();
    await shot("06-ticket-" + (index + 1));
  }
  for (const [rule, amount] of [["T01", "¥150.00"], ["BUD01", "¥200.00"]]) {
    const item = page.locator('[data-rule="' + rule + '"]').filter({ hasText: amount });
    await item.evaluate(el => el.scrollIntoView({ block: "center" }));
    await shot("06-" + rule);
  }
  const entry = button("单据助手");
  await entry.press("Enter");
  await page.locator(".assistant-drawer:focus-within").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".assistant-entry button:focus").waitFor();
  await page.locator(".assistant-drawer .ant-drawer-content").waitFor({ state: "hidden" });
  await entry.press("Enter");
  if (show) {
    await show.ask("explain_amount", "M1", shot);
    await show.ask("hotel", "C1", shot);
  } else await page.locator("[data-intent=hotel]").click();
  await text("规则回答").waitFor();
  const hotel = page.locator('[data-ref$="#3"]');
  // 业务：酒店票与住宿条款需分别可回查，避免乱码链接仍能跳转而误判为通过。
  const clause = page.locator('[data-ref="差旅费:3.2 住宿费限额"]');
  await clause.filter({ hasText: "差旅费:3.2 住宿费限额" }).waitFor();
  await page.locator(".assistant-response").getByText(/普通员工不超过 300 元\/晚/).waitFor();
  await hotel.scrollIntoViewIfNeeded();
  await shot("06-assistant");
  await hotel.press("Enter");
  await page.locator(".ticket-preview:focus").filter({ hasText: "酒店发票" }).waitFor();
  await shot("06-hotel");
  await entry.click();
  await clause.click();
  await page.locator("[data-clause]:focus").waitFor();
  await shot("06-clause");
  passed("逐票切换、两项超额、助手 Esc 恢复和酒店票及条款引用聚焦");
  const submitted = await ledger(0);
  await logout();
  await cashier();
  await snapshot("07-submitted", nav, submitted, true, false, false);
  await logout();

  for (const [actor, next, label] of [["2001", "leader_decision", "08-reviewed"], ["4001", "done", "09-approved"]]) {
    await login(actor, ["审批中心"]);
    if (mobile && reports) {
      stage("消息 " + actor);
      const inbox = "/api/messages?page=1";
      const data = await (await checkStatus(inbox, 200, () => activate(button(/^消息中心/)))).json();
      const item = data.items.find(entry => entry.request_id === id && !entry.read_at);
      assert.ok(item.can_open);
      const entry = page.locator(".inbox article").filter({ hasText: id });
      await entry.getByText("未读").waitFor();
      await shot(label + "-inbox");
      await checkStatus("/api/messages/" + item.message_id + "/read", 204,
        () => activate(entry.getByRole("button", { name: "查看单据" })));
      const detail = page.locator(".request-modal");
      await detail.getByText(id, { exact: false }).first().waitFor();
      await activate(detail.locator(".ant-modal-close"));
      await detail.waitFor({ state: "hidden" });
      await entry.getByText("已读", { exact: true }).waitFor();
      assert.equal((await (await get(inbox)).json()).unread, data.unread - 1);
      await activate(page.locator(".inbox .ant-drawer-close"));
      await page.locator(".inbox").waitFor({ state: "hidden" });
      passed(actor + " 触摸消息、回查本单并核对已读");
    }
    stage("审批 " + actor);
    const open = button("查看并处理");
    await open.click({ trial: true });
    await shot(label + "-queue");
    if (mobile && reports) await activate(open);
    else await open.press("Enter");
    await page.locator(".ant-modal-close").click({ trial: true });
    await shot(label + "-open");
    await page.locator(".ant-modal:focus-within").waitFor();
    await checkStatus(mainPath() + "/decide", 400, () => button("批准").click());
    await page.locator("#comment:focus").waitFor();
    await shot(label + "-required");
    await page.locator(".ant-modal textarea").fill("已核对住宿超标 150 元与预算超额 200 元，同意整单特批");
    await button("批准").click({ trial: true });
    await shot(label + "-comment");
    // 作用：暂缓队列回读，模拟公网审批已成功、旧行仍在的窗口，不改写业务响应。
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    const queue = "**/api/requests?approver_id=" + actor;
    const delay = async route => { await gate; await route.fallback(); };
    await page.route(queue, delay);
    try {
      const result = await (await checkStatus(mainPath() + "/decide", 200, () => activate(button("批准")))).json();
      assert.deepEqual([result.current_step, result.decision.actor], [next, actor]);
      await closeResult();
      assert.ok(await open.isVisible());
      await page.locator(".refresh button:focus").waitFor();
    } finally {
      resume();
    }
    await open.waitFor({ state: "hidden" });
    await page.unroute(queue, delay);
    await page.locator(".refresh button:focus").waitFor();
    passed(actor + " 批注校验聚焦、批准后焦点回到队列");
    const final = actor === "4001";
    if (final) {
      let calls = 0;
      const watch = r => { if (new URL(r.url()).pathname === details) calls++; };
      page.on("request", watch);
      const summary = await response(overview, nav);
      assert.deepEqual(summary.drilldown_metrics, []);
      await text("当前账号仅可查看汇总，无单据明细权限").waitFor();
      assert.equal(await page.locator("button.dashboard-metric, .dashboard-details").count(), 0);
      assert.equal(calls, 0);
      page.off("request", watch);
      assert.equal((await get(details + "?metric=paid")).status(), 403);
      await shot("09-leader");
      await denied("4001", ["paid", "approved"]);
      await download("leader", summary);
      passed("员工无入口，领导仅汇总，未发明细请求，直接读取 403");
    } else assert.equal((await get(overview)).status(), 403);
    await logout();
    await login("1001", employee, true, true);
    const budget = await ledger(final ? 2000 : 0);
    await logout();
    await cashier();
    await snapshot(label, home, budget, !final, final, false);
    if (!final) await logout();
  }
  stage("赵六模拟付款并重新进入看板");
  if (show) {
    await navigate("出纳端");
    await page.getByRole("tab", { name: "待打款（1）" }).waitFor();
  } else {
    // 作用：仅挂起并中断一次待付读取，核对加载、错误和重试，不修改任何响应金额。
    let interrupt;
    const gate = new Promise(resolve => { interrupt = resolve; });
    await page.route("**/api/requests?status=approved", async route => {
      await gate;
      await route.abort();
    }, { times: 1 });
    try {
      await navigate("出纳端");
      await page.locator(".table-card .ant-spin-spinning").waitFor();
      assert.equal(await page.getByRole("tab").count(), 0);
      await shot("10-loading");
    } finally {
      interrupt();
    }
    await button("重试").waitFor();
    await shot("10-retry");
    await button("重试").click();
    await page.getByRole("tab", { name: "待打款（1）" }).waitFor();
    passed("出纳加载与断连不显示零笔，重试恢复真实待付");
  }
  await page.getByRole("row").filter({ hasText: id }).getByRole("button").click();
  await button("确认模拟打款").click({ trial: true });
  await shot("10-confirm");
  const payment = await (await checkStatus(mainPath() + "/pay", 200, () => activate(button("确认模拟打款")))).json();
  assert.equal(payment.status, "paid");
  await closeResult();
  await view(nav, {}, "4260.00", [id, history, cross.request_id].sort().reverse());
  await logout();
  await login("1001", employee, true, true);
  const budget = await ledger(2000);
  const employeeView = await (await get(mainPath())).json();
  assert.equal(employeeView.payment.time, payment.payment.time);
  await navigate("事前申请");
  await text("已超预算 200.00 元").scrollIntoViewIfNeeded();
  assert.match(await page.locator(".budget .over").textContent(), /¥-200\.00/);
  await shot("10-budget");
  if (!show) await employeeTimeline();
  async function employeeTimeline() {
    await navigate("我的报销");
    const mine = page.getByRole("row").filter({ hasText: id }).getByRole("button");
    await mine.click();
    await page.locator(".ant-modal-close").click({ trial: true });
    await page.locator('[data-decision="pay"]').scrollIntoViewIfNeeded();
    assert.equal(await page.locator('[data-decision="approve"]').count(), 2);
    await shot("10-timeline");
    if (show) {
      await entry.click();
      await show.ask("progress", "P3", shot);
      await page.locator(".assistant-drawer .ant-drawer-close").click();
      await page.locator(".assistant-drawer .ant-drawer-content").waitFor({ state: "hidden" });
      await page.locator(".ant-modal-close").click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      return;
    }
    await page.keyboard.press("Escape");
    await page.locator(".ant-table button:focus").waitFor();
  }
  await logout();
  await cashier();
  await view(home, {}, "4260.00", [id, history, cross.request_id].sort().reverse());
  await snapshot("11-paid", refresh, budget, false, false, true);
  stage("已付原单");
  const detail = await (await checkStatus(mainPath(), 200, () => rows().getByText(id).click())).json();
  assert.equal(detail.status, "paid");
  const dialog = page.getByRole("dialog");
  await dialog.locator(".detail-heading").filter({ hasText: id }).filter({ hasText: "已打款" }).waitFor();
  await page.locator(".ant-modal-close").click({ trial: true });
  assert.equal(await dialog.getByRole("link", { name: /查看原件/ }).count(), 0);
  await shot("12-paid-original");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator(".dashboard-details button:focus").waitFor();
  assert.deepEqual(page.viewportSize(), results.viewport);
  passed("付款后重进和手动刷新，已付卡找到原单，详情无原件，员工可查付款记录及负余额");
  if (show) {
    await logout();
    await login("1001", employee, true, true);
    await employeeTimeline();
    await logout();
    return;
  }

  // 作用：只改变容器宽度，确认两个 SVG 都重排；窄屏仅允许表内滚动。
  async function layout(name) {
    stage(name);
    await page.waitForFunction(() => [...document.querySelectorAll(".dashboard-chart")].every(el =>
      Math.abs(el.clientWidth - el.querySelector("svg").getBoundingClientRect().width) <= 1));
    await top();
    await shot(name);
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  await layout("13-wide");
  await button("收起菜单").click();
  await page.waitForFunction(() => document.querySelector(".sidebar").offsetWidth === 76);
  await layout("14-collapsed");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".sidebar").waitFor({ state: "hidden" });
  await layout("15-narrow");
  await download("narrow", results.stages.at(-1).paid);
  const scroller = page.locator(".dashboard-details .ant-table-content");
  await scroller.scrollIntoViewIfNeeded();
  assert.ok(await scroller.evaluate(el => el.scrollWidth > el.clientWidth));
  assert.ok(await scroller.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft > 0 && window.scrollX === 0;
  }));
  await shot("16-scrolled");
  await scroller.evaluate(el => { el.scrollLeft = 0; });
  await shot("16-narrow-table");
  await rows().getByText(id).click();
  await dialog.locator(".detail-heading").filter({ hasText: id }).waitFor();
  await shot("17-narrow-original");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1366, height: 768 });
  await button("展开菜单").click();
  await page.waitForFunction(() => document.querySelector(".sidebar").offsetWidth === 224);
  await layout("18-projector");
  passed("1366×768、1920×1080、收起侧栏与 390×844，图表自适应、表内滚动和窄屏原单");

  stage("每页一单");
  async function choose(selector, value) {
    await page.locator(selector + " .ant-select-selector").click();
    await page.locator(".ant-select-item-option:visible").filter({ hasText: value }).click();
  }
  const all = [id, history, cross.request_id].sort().reverse();
  results.pages = [];
  for (const [index, rid] of all.entries()) {
    const number = index + 1;
    const action = index ? () => page.locator(".ant-pagination-item-" + number).click()
      : () => choose(".dashboard-details", /^1\s*条/);
    const one = await table(action, { metric: "paid", total: 3, page_size: 1, page: number }, "4260.00", [rid]);
    results.pages.push(one);
    await page.locator(".ant-pagination").scrollIntoViewIfNeeded();
    await shot("19-page-" + number);
  }
  assert.equal(sum(results.pages.flatMap(p => p.items)), 426000);
  await download("page-three", results.stages.at(-1).paid);
  passed("逐页取遍 3 单，无重复，全量 4,260.00 元保持不变");

  stage("筛选重置分页和跨月");
  const rd = { dept: "研发部" };
  const travel = { ...rd, expense_group: "travel" };
  const dept = page.getByRole("searchbox", { name: "提交部门" });
  await dept.fill(rd.dept);
  await view(() => dept.press("Enter"), rd, "2000.00", [cross.request_id]);
  const current = await view(() => choose(".dashboard-filters", "差旅"), travel, "2000.00", [cross.request_id]);
  assert.deepEqual(current.overview.trend.map(t => t.amount), ["0.00", "0.00", "0.00", "0.00", "260.00", "2000.00"]);
  await shot("20-cross-current");
  await download("current", current.paid);
  const selectMonth = async value => {
    const picker = page.locator("#paid-month");
    await picker.click();
    await picker.fill(value);
    await picker.press("Enter");
  };
  const last = baseline.trend.at(-2).month;
  const before = await view(() => selectMonth(last), { ...travel, month: last }, "260.00", [previous.request_id]);
  assert.equal(before.paid.items[0].payment_time, previous.payment_time);
  assert.equal(current.paid.items[0].payment_time, cross.payment_time);
  await shot("21-cross-previous");
  await download("previous", before.paid);
  const emptyMonth = baseline.trend.at(-3).month;
  const empty = await view(() => selectMonth(emptyMonth), { ...travel, month: emptyMonth }, "0.00", []);
  await text("所选月暂无付款").waitFor();
  await shot("22-empty");
  await download("empty", empty.paid);
  await download("empty-summary", empty.overview);
  if (reports) {
    await page.route("**" + exportPath, route => route.fulfill({ status: 503, json: { detail: "报表暂不可用" } }), { times: 1 });
    await button("汇总 PDF").click();
    await text("报表暂不可用").waitFor();
    await shot("22-export-failed");
    await download("retry", empty.overview);
    await text("报表暂不可用").waitFor({ state: "hidden" });
    passed("全阶段汇总、仅授权明细、分页外、跨月与空月下载，503 后手动重试");
  }
  results.months = [before, current, empty];
  // 业务：切指标与刷新保留当前部门、费用组、月份，不带入另一指标的页码。
  const pending = { ...travel, month: emptyMonth, metric: "approved", page: 1, total: 0 };
  await table(() => button("查看待付款明细").click(), pending, "0.00", []);
  await table(refresh, pending, "0.00", []);
  await table(() => button("查看已付款明细").click(), { ...pending, metric: "paid" }, "0.00", []);
  passed("第 3 页切部门回第 1 页，研发差旅跨月按付款时间仅计一次，空月无分类或明细");

  stage("失败与重试");
  // 作用：只为错误分支中断一次本地请求，重试及所有金额均走原接口。
  for (const [index, endpoint] of [overview, details].entries()) {
    await page.route("**" + endpoint + "*", route => route.abort(), { times: 1 });
    await refresh();
    await button("重试").waitFor();
    assert.equal(await rows().count(), 0);
    await shot("23-error-" + index);
    await table(() => button("重试").click(), { total: 0, month: emptyMonth, ...travel }, "0.00", []);
  }
  await logout();
  await login("1002", employee, true, true);
  assert.equal(await page.locator(".dashboard, .request-modal").count(), 0);
  assert.equal(await page.getByText(id).count(), 0);
  await shot("24-switch");
  await logout();
  passed("汇总与明细失败均能重试，换人后无看板、旧明细或原单");
};
