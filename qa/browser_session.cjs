// S10 真实浏览器验收。--assistant 默认离线，仅该专项可追加 --online。
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { chromium } = require("playwright");

const python = process.env.S14_PYTHON || path.resolve(".venv/Scripts/python.exe");
const base = "http://127.0.0.1:5173";
const env = { ...process.env, PYTHON_DOTENV_DISABLED: "1", PYTHONUTF8: "1", FLOWINVOICE_REDIS_DSN: "memory://" };
delete env.DEEPSEEK_API_KEY;
env.FLOWINVOICE_LLM_API_KEY = "";
const assistant = process.argv.includes("--assistant");
const rehearsal = process.argv.includes("--rehearse");
const upgrade = process.argv.includes("--upgrade");
const delivery = upgrade || process.argv.includes("--delivery");
const organization = delivery || process.argv.includes("--organization");
const audit = process.argv.includes("--audit");
const users = audit || organization || process.argv.includes("--users");
if (users) assert.ok(process.env.PYTHON_DOTENV_DISABLED === "1" && !process.argv.includes("--online"));
const reports = process.argv.includes("--reports");
if (reports) assert.ok(!users && !rehearsal && !assistant && process.env.PYTHON_DOTENV_DISABLED === "1");
const dashboard = rehearsal || reports || process.argv.includes("--dashboard");
const messages = process.argv.includes("--messages");
const settings = process.argv.includes("--settings");
if (settings) assert.ok(!users && !dashboard && !assistant && !messages && !process.argv.includes("--online")
  && process.env.PYTHON_DOTENV_DISABLED === "1");
if (messages) assert.ok(!users && !dashboard && !assistant && !process.argv.includes("--online")
  && process.env.PYTHON_DOTENV_DISABLED === "1");
const chat = process.argv.includes("--chat") && !messages;
if (chat) assert.ok(!users && !dashboard && !assistant && !process.argv.includes("--online")
  && process.env.PYTHON_DOTENV_DISABLED === "1");
if (rehearsal) assert.ok(!assistant && !process.argv.includes("--online") && process.env.PYTHON_DOTENV_DISABLED === "1");
const narrow = dashboard && process.argv.includes("--narrow");
const wide = dashboard && process.argv.includes("--wide");
const online = assistant && process.argv.includes("--online");
const boundary = process.argv.includes("--boundary");
if (boundary) assert.ok(assistant && !online && process.env.PYTHON_DOTENV_DISABLED === "1");
const options = { env, windowsHide: true, stdio: "ignore" };
const password = randomBytes(24).toString("hex");
let step = "批次初始化";

// 作用：只向本次成功启动的本地服务发送测试数据，端口冲突时停止。
async function ready(child, url, expected) {
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null);
    const response = await fetch(url).catch(() => null);
    if (response?.status === expected) return;
    await wait(150);
  }
  throw Error("启动超时");
}

async function verify(browser, directory, output, restart, adminPassword) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  // 作用：从登录开始固定主案例尺寸，窄屏同时验证系统减少动效偏好。
  const viewport = narrow ? { width: 390, height: 844 } : wide ? { width: 1920, height: 1080 } : { width: 1366, height: 768 };
  let context = await browser.newContext({ viewport, hasTouch: narrow, locale: "zh-CN", reducedMotion: narrow ? "reduce" : "no-preference",
    ...(rehearsal ? { serviceWorkers: "block", recordVideo: { dir: output, size: viewport } } : {}) });
  if (boundary || rehearsal || chat || messages || reports || settings) await context.route("**/*", route =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  let page = await context.newPage();
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  // 作用：仅记录是否存在离站请求，不输出 URL、凭据或响应内容。
  context.on("request", (r) => {
    if (r.url().startsWith("http") && new URL(r.url()).origin !== base) errors.push("external");
  });
  const results = { batch: manifest.batch, browser: browser.version(), frontend: path.basename(process.argv[2]), viewport, checks: [] };
  const show = rehearsal && require("./browser_rehearsal.cjs")(page, results, checkResponse);
  async function checkResponse(action) {
    return (await checkStatus("/api/assistant/ask", 200, action)).json();
  }
  const passed = (check) => {
    results.checks.push(check);
    console.log("通过", check);
  };
  const text = (value) => page.getByText(value, { exact: true }).first();
  const menu = (name) => page.getByRole("menuitem", { name, exact: true });
  const button = (name) => page.getByRole("button", { name });
  let field = page.getByPlaceholder("请输入密码");
  const shot = async (name, target = page) => {
    const passwordField = target.getByPlaceholder("请输入密码");
    if (await passwordField.count()) assert.ok(!(await passwordField.inputValue()));
    assert.equal(await target.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, name);
    // 作用：等弹窗动画真正结束，避免只截到遮罩或刷新瞬间的加载状态。
    const dialog = target.getByRole("dialog").last();
    if (await dialog.isVisible()) {
      await target.waitForFunction((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && getComputedStyle(el).opacity === "1" && !el.getAnimations().length
          && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }, await dialog.elementHandle());
    }
    await target.screenshot({ path: path.join(output, name + ".png"), animations: "disabled" });
    if (show) await show.pause(name);
  };
  const checkStatus = async (url, status, action) => {
    const [response] = await Promise.all([page.waitForResponse((r) => r.url() === base + url), action()]);
    assert.equal(response.status(), status);
    return response;
  };
  // 业务：核对工作台实际发起的列表请求，避免在浏览器中先取全量再按角色隐藏。
  let homeQueries;
  function trackHome(request) {
    const url = new URL(request.url());
    if (homeQueries && url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/auth/")) {
      homeQueries.add(url.pathname + url.search);
    }
  }
  page.on("request", trackHome);
  let identity = "1001";
  async function login(id, menus, valid = true, stay = false) {
    step = "登录 " + id;
    // 业务：整体验收不同身份不共享任何浏览器存储，仍要先完成真实退出。
    if ((reports || audit && dashboard) && identity !== id) {
      await context.close();
      context = await browser.newContext({ viewport, hasTouch: narrow, locale: "zh-CN", reducedMotion: narrow ? "reduce" : "no-preference" });
      await context.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      page = await context.newPage();
      page.setDefaultTimeout(9000);
      page.on("pageerror", error => errors.push(error.name));
      page.on("request", trackHome);
      field = page.getByPlaceholder("请输入密码");
      await checkStatus("/api/auth/me", 401, () => page.goto(base));
      identity = id;
    }
    const username = page.getByPlaceholder("请输入工号");
    await username.fill(id);
    await username.press("Tab");
    assert.ok(await field.evaluate((el) => el === document.activeElement));
    await field.fill(valid ? password : randomBytes(16).toString("hex"));
    homeQueries = new Set();
    await checkStatus("/api/auth/login", valid ? 200 : 401, () => field.press("Enter"));
    if (!valid) {
      await text("账号或口令错误").waitFor();
      await page.locator('input[placeholder="请输入密码"]:focus').waitFor();
      await shot("02-wrong-login");
      return;
    }
    await page.locator("header").filter({ hasText: id }).waitFor();
    assert.ok(await button("退出登录").isVisible());
    await page.getByRole("heading", { name: "工作台", exact: true }).waitFor();
    await page.locator(".workbench-intro").filter({ hasText: id }).filter({ hasText: "模拟验真 · 模拟付款" }).waitFor();
    if (page.viewportSize().width < 992) await button("打开菜单").click();
    await menu("工作台").waitFor();
    // 业务：核对菜单与工作台双入口，直属经理的审批权不授予公司汇总权。
    assert.equal(await menu("财务看板").isVisible(), ["3001", "4001"].includes(id));
    await page.locator(".ant-menu-item-selected").filter({ hasText: "工作台" }).waitFor();
    for (const item of ["提交报销", "审批中心", "出纳端", "我的报销", "事前申请"]) {
      assert.equal(await menu(item).isVisible(), menus.includes(item), item);
    }
    const mobile = page.viewportSize().width < 992;
    if (mobile) {
      await page.keyboard.press("Escape");
      await page.locator(".ant-drawer").waitFor({ state: "hidden" });
    }
    await page.locator(".queue-actions").waitFor();
    assert.equal(await button("财务看板").isVisible(), ["3001", "4001"].includes(id));
    const scope = menus.includes("我的报销") ? "employee_id=" + id
      : menus.includes("审批中心") ? "approver_id=" + id : "status=approved";
    assert.deepEqual([...homeQueries].sort(), ["/api/messages?page=0", "/api/requests?" + scope]);
    homeQueries = null;
    if (!stay) {
      // 作用：旧用例从新的默认首页进入原业务页，保留原菜单、标题和键盘断言。
      await button(menus[0] === "提交报销" ? "提交报销" : "进入" + menus[0]).click();
      await page.getByRole("heading", { name: menus[0], exact: true }).waitFor();
      if (mobile) await button("打开菜单").click();
      await page.locator(".ant-menu-item-selected").filter({ hasText: menus[0] }).waitFor();
      if (narrow && mobile) {
        await page.keyboard.press("Escape");
        await page.locator(".ant-drawer").waitFor({ state: "hidden" });
      }
    }
    passed(id + " 工作台与权限菜单");
    return page;
  }
  async function logout() {
    step = "退出";
    await checkStatus("/api/auth/logout", 204, () => button("退出登录").click());
    await field.waitFor();
    assert.equal(await page.locator("header").count(), 0);
  }

  if (show) await show.open(shot);
  step = "匿名访问";
  const history = "/api/requests/" + manifest.history_request_id;
  assert.equal((await context.request.get(base + history)).status(), 401);
  await checkStatus("/api/auth/me", 401, () => page.goto(base));
  await field.waitFor();
  await shot("01-login");
  const employee = ["提交报销", "我的报销", "事前申请"];
  if (!show) {
    await login("1001", employee, false);
    passed("匿名详情和 me 401，错误登录 401");
  }
  await login("1001", employee, true, true);
  step = "刷新恢复";
  await checkStatus("/api/auth/me", 200, () => page.reload());
  if (narrow) await button("打开菜单").click();
  await menu("提交报销").waitFor();
  if (narrow) {
    await page.locator(".nav-drawer:focus-within").waitFor();
    await shot("03-nav");
    await page.keyboard.press("Escape");
    await page.locator(".menu-toggle:focus").waitFor();
    await page.locator(".nav-drawer").waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches
      && getComputedStyle(document.querySelector(".menu-toggle")).transitionDuration === "0s"));
    passed("菜单焦点、Esc 恢复及减少动效");
  }
  assert.ok((await page.locator("header").innerText()).includes("张三"));
  await button("全部报销").waitFor();
  await shot("03-refresh");
  passed("刷新恢复身份");

  const get = (url) => context.request.get(base + url);
  const submit = () => button(/提交报销，交给/).click();
  const selectAdvance = async () => {
    await page.locator(".ant-select-selector").click();
    await page.locator(".ant-select-item-option").filter({ hasText: manifest.app_id }).click();
  };
  // 业务：成功后显示最新只读详情，再关闭返回已刷新的队列。
  const closeResult = async () => {
    await page.locator(".decision").getByRole("button", { name: "关闭详情" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  };
  if (settings || messages || chat || dashboard || assistant || process.argv.includes("--workbench") || process.argv.includes("--detail")) {
    const script = settings ? "./browser_settings.cjs" : messages ? "./browser_messages.cjs" : chat ? "./browser_chat.cjs" : dashboard ? "./browser_dashboard.cjs" : assistant ? "./browser_assistant.cjs"
      : process.argv.includes("--detail") ? "./browser_detail.cjs" : "./browser_workbench.cjs";
    await require(script)({
      online, boundary, output, base, browser, password, show, reports,
      closeResult, restart, adminPassword,
      page, context, directory, manifest, results, login, logout, employee, menu, text, button,
      checkStatus, shot, passed, get, submit, selectAdvance, stage: (name) => { step = name; },
    });
    assert.deepEqual(errors, []);
    if (show) {
      await show.finish(shot);
      assert.deepEqual(errors, []);
      const video = page.video();
      await context.close();
      results.video = path.basename(await video.path());
    }
    fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify(results, null, 2) + "\n", { flag: "wx" });
    return;
  }
  await button("提交报销").click();
  if (process.argv.includes("--similar")) {
    // 业务：B06 独占新批，换票号和销方，保持日期、员工一致。
    const rail = manifest.tickets[0];
    const source = fs.readFileSync(path.join(directory, "tickets", rail.file), "utf8");
    const ids = [];
    for (const [suffix, amount, seller, count] of [
      ["A", "1100", "远行客运有限公司", 0],
      ["B", "1000", "远行客运有限公司", 1],
      ["C", "1000", "山海客运有限公司", 0],
    ]) {
      step = "B06 提交 " + suffix;
      if (ids.length) {
        await checkStatus("/api/auth/me", 200, () => page.reload());
        await button("提交报销").click();
      }
      const raw = source.replace(rail.invoice_no, "S08-" + suffix).replace("528.50", amount + ".00");
      await page.locator('input[type="file"]').setInputFiles({
        name: suffix + ".txt", mimeType: "text/plain", buffer: Buffer.from(raw + "\n销售方名称: " + seller + "\n"),
      });
      await page.getByText("直接报销（未做事前申请）").click();
      await page.locator("#declared_amount").fill(amount);
      const item = await (await checkStatus("/api/reimburse", 200, submit)).json();
      ids.push(item.request_id);
      assert.equal(item.total_amount, Number(amount));
      assert.deepEqual(item.approval_chain.map((node) => node.id), ["2001"]);
      const report = item.risk_report;
      assert.deepEqual([report.review_count, report.notice_count], [0, count]);
      const evidence = page.locator(".request-detail .risk-evidence");
      await evidence.waitFor();
      assert.equal(await evidence.getByText(/R01 整单/).count(), count);
      if (count) {
        const notice = report.items.find((i) => i.rule_id === "R01");
        assert.deepEqual([notice.observed, notice.limit], ["2100.00", "2000.00"]);
        assert.deepEqual(notice.matches.map((m) => m.request_id), [ids[1], ids[0]]);
        assert.ok((await evidence.innerText()).includes("关联单 " + ids[0]));
        assert.ok((await evidence.innerText()).includes("2,100.00"));
        results.notice = notice;
      }
      await evidence.evaluate((node) => node.scrollIntoView({ block: "center" }));
      await shot("B06-" + suffix);
      passed("B06 " + seller + " " + amount + " 元，提示 " + count + " 项");
    }
    results.ids = ids;
    assert.equal((await (await get("/api/requests/" + ids[0])).json()).risk_report.notice_count, 0);
    await logout();
    await login("2001", ["审批中心"]);
    step = "B06 空意见批准";
    await page.getByRole("row").filter({ hasText: ids[1] }).getByRole("button", { name: "查看并处理" }).click();
    const modal = page.locator(".ant-modal");
    await modal.getByText(/建议核对相似报销/).waitFor();
    assert.equal(await modal.locator("textarea").inputValue(), "");
    await shot("B06-review");
    const response = await checkStatus("/api/requests/" + ids[1] + "/decide", 200, () => button(/批\s*准/).click());
    const approved = await response.json();
    assert.equal(approved.status, "approved");
    assert.equal(approved.total_amount, 1000);
    await closeResult();
    await modal.waitFor({ state: "hidden" });
    await logout();
    passed("首单未回填，第二单仅 R01，直属经理空意见批准 1,000 元");
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify(results, null, 2) + "\n", { flag: "wx" });
    return;
  }
  // 业务：主案例独占新批次，保留原有分两单的 S03/S04 回归路径。
  if (process.argv.includes("--approval")) {
    const read = async (url) => {
      const response = await get(url);
      assert.equal(response.status(), 200);
      return response.json();
    };
    const post = async (url, data) => context.request.post(base + url, {
      headers: { "X-CSRF-Token": (await read("/api/auth/me")).csrf_token }, data,
    });
    const files = manifest.tickets.map((t) => path.join(directory, "tickets", t.file));
    // 业务：独立出纳会话只读列表，按单核对待付、已付，历史直报只进入已付基线。
    const finance = await browser.newContext();
    const auth = await finance.request.post(base + "/api/auth/login", { data: { username: "3001", password } });
    assert.equal(auth.status(), 200);
    async function financeTotals() {
      const response = await finance.request.get(base + "/api/requests");
      assert.equal(response.status(), 200);
      const rows = await response.json();
      const sum = (status) => rows.filter((r) => r.status === status)
        .reduce((cents, r) => cents + Math.round(r.amount * 100), 0) / 100;
      return { approved: sum("approved"), paid: sum("paid") };
    }
    results.baseline = await financeTotals();
    assert.deepEqual(results.baseline, { approved: 0, paid: 260 });
    step = "四票同时提交";
    await page.locator('input[type="file"]').setInputFiles(files);
    await selectAdvance();
    await page.getByPlaceholder("如：上海客户拜访往返高铁").fill("上海客户拜访往返及住宿");
    const selected = await page.locator(".ant-select-selection-item").innerText();
    for (const field of [manifest.app_id, "¥1,800.00", "¥0.00", "已占用", "可用余额"]) assert.ok(selected.includes(field));
    await page.locator(".ant-select-selection-item").scrollIntoViewIfNeeded();
    await shot("05-selection");
    const main = await (await checkStatus("/api/reimburse", 200, submit)).json();
    const rid = main.request_id;
    const pathMain = "/api/requests/" + rid;
    assert.equal(main.advance_application.app_id, manifest.app_id);
    assert.equal(main.employee_dept_snapshot, "销售部");
    assert.deepEqual(main.approval_chain.map((a) => a.id), ["2001", "4001"]);
    const amounts = main.tickets.map((t) => t.invoice_data.amount);
    assert.deepEqual(amounts, [528.5, 1021.5, 450]);
    assert.equal(main.total_amount, 2000);
    assert.equal(main.rejected.length, 1);
    assert.equal(main.rejected[0].category, "duplicate_invoice");
    assert.equal(main.rejected[0].amount, 260);
    const failedChecks = main.compliance_checks.filter((c) => !c.passed);
    assert.equal(failedChecks.length, 2);
    assert.equal(main.policy_version, "travel-demo-v1");
    const report = main.risk_report;
    assert.deepEqual([report.review_count, report.notice_count], [2, 0]);
    assert.deepEqual(report.items.map((i) => [i.rule_id, i.action, i.difference]), [
      ["T01", "comment_required", "150.00"], ["BUD01", "comment_required", "200.00"], ["T02", "passed", null],
    ]);
    assert.deepEqual(report.evidence_refs, [1, 2, 3, 4].map((n) => rid + "#" + n));
    assert.equal(main.rejected[0].active_invoice_check, "duplicate");
    assert.equal(main.rejected[0].mock_verification, "passed");
    await text("需批注 2 项 · 提示 0 项 · 拒收 1 张").waitFor();
    await text("travel-demo-v1").waitFor();
    passed("逐票引用与版本、模拟验真和活动查重、住宿超标 150 和预算超额 200 分列");
    results.main = { request_id: rid, app_id: manifest.app_id, amounts, rejected: main.rejected[0].amount,
      total: main.total_amount, checks: failedChecks.map((c) => c.detail), stages: [] };
    await text(rid).scrollIntoViewIfNeeded();
    await shot("06-submitted");
    await page.locator(".status").filter({ hasText: "需批注" }).first().evaluate((el) => el.scrollIntoView({ block: "center" }));
    const evidence = page.locator(".request-detail .risk-evidence");
    for (const amount of ["¥150.00", "¥200.00"]) {
      const value = evidence.getByText(amount, { exact: true });
      assert.equal(await value.evaluate((el) => getComputedStyle(el).display), "inline-block");
    }
    await shot("07-checks");
    await page.getByText("C-住宿数电票.xml", { exact: true }).last().evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot("07-tickets");
    assert.equal((await post(pathMain + "/decide", { action: "approve" })).status(), 403);
    passed("张三显式关联申请，四票同单 3 入审、1 重复、两项需批注，员工自批 403");

    async function reconcile(status, node, reserved, name) {
      step = "申请对账 " + status + node;
      const detail = await read(pathMain);
      const app = (await read("/api/advances")).find((a) => a.app_id === manifest.app_id);
      assert.equal(detail.status, status);
      assert.equal(detail.current_step, node);
      assert.equal(app.estimated_amount, 1800);
      assert.equal(app.reserved_amount, reserved);
      assert.equal(app.remaining_amount, 1800 - reserved);
      assert.deepEqual(detail.allowed_actions, []);
      const totals = await financeTotals();
      assert.equal(totals.approved, status === "approved" ? 2000 : 0);
      assert.equal(totals.paid, status === "paid" ? 2260 : 260);
      results.main.stages.push({ status, node, reserved, remaining: app.remaining_amount, totals,
        actors: (detail.approval_records ?? []).map((r) => r.actor) });
      await menu("事前申请").click();
      await text(manifest.app_id).waitFor();
      if (reserved) await text("已超预算 200.00 元").waitFor();
      await shot(name);
      passed(name + " 占用 " + reserved + " 余额 " + app.remaining_amount);
      await logout();
    }
    await reconcile("in_review", "review", 0, "08-review-budget");
    await login("1002", employee);
    step = "周八提交";
    await page.locator('input[type="file"]').setInputFiles({
      name: "研发出差.txt", mimeType: "text/plain",
      buffer: Buffer.from(fs.readFileSync(files[0], "utf8").replace(manifest.tickets[0].invoice_no,
        manifest.batch + "-RD").replace("张三", "周八")),
    });
    await page.getByText("直接报销（未做事前申请）").click();
    const rd = await (await checkStatus("/api/reimburse", 200, submit)).json();
    results.rd_id = rd.request_id;
    assert.equal(rd.employee_dept_snapshot, "研发部");
    assert.equal(rd.approval_chain[0].id, "2003");
    await text(rd.request_id).waitFor();
    await logout();
    for (const [id, own, other] of [["2003", rd.request_id, rid], ["2001", rid, rd.request_id]]) {
      await login(id, ["审批中心"]);
      step = "跨部门待办 " + id;
      const todos = await read("/api/requests?approver_id=" + id);
      assert.deepEqual(todos.map((r) => r.request_id), [own]);
      assert.deepEqual(todos[0].allowed_actions, ["approve", "return"]);
      assert.equal((await get("/api/requests/" + other)).status(), 404);
      assert.equal((await post("/api/requests/" + other + "/decide", { action: "approve" })).status(), 404);
      await text(own).waitFor();
      await shot("09-todo-" + id);
      await logout();
    }
    await login("4001", ["审批中心"]);
    assert.equal((await post(pathMain + "/decide", { action: "approve" })).status(), 404);
    await logout();
    passed("两部门各一条待办，经理交叉查询和处理均 404，提前终审 404");

    for (const [id, comment, next] of [
      ["2001", "住宿超标 150 元，预算超额 200 元，已核实出差需要，同意特批", "leader_decision"],
      ["4001", "核对两项超额，批准整单 2,000 元", "done"],
    ]) {
      await login(id, ["审批中心"]);
      step = "两级审批 " + id;
      await button("查看并处理").click();
      const approve = button(/批\s*准/);
      await approve.click({ trial: true });
      await checkStatus(pathMain + "/decide", 400, () => approve.click());
      await page.getByText(/批准前请填写审批意见/).waitFor();
      await shot("10-empty-" + id);
      await page.locator(".ant-modal textarea").fill(comment);
      await page.locator(".ant-message-notice").waitFor({ state: "hidden" });
      await shot("11-opinion-" + id);
      const result = await (await checkStatus(pathMain + "/decide", 200, () => approve.click())).json();
      assert.equal(result.current_step, next);
      assert.equal(result.decision.actor, id);
      assert.deepEqual(result.allowed_actions, []);
      await closeResult();
      await page.locator(".ant-modal").waitFor({ state: "hidden" });
      assert.equal((await get(pathMain)).status(), 200);
      passed(id + " 空意见 400，补填后推进，已处理单可查");
      await logout();
      await login("1001", employee);
      if (id === "2001") await reconcile("in_review", next, 0, "12-leader-budget");
      else {
        assert.equal((await post(pathMain + "/pay", {})).status(), 403);
        await reconcile("approved", next, 2000, "13-approved-budget");
      }
    }
    await login("3001", ["出纳端"]);
    step = "模拟付款对账";
    assert.equal((await post(pathMain + "/decide", { action: "approve" })).status(), 403);
    assert.deepEqual((await read(pathMain)).allowed_actions, ["pay"]);
    await text(rid).waitFor();
    await button(/查\s*看/).first().click();
    const payButton = button("确认模拟打款");
    await payButton.click({ trial: true });
    await shot("14-cashier");
    const paid = await (await checkStatus(pathMain + "/pay", 200, () => payButton.click())).json();
    assert.equal(paid.status, "paid");
    assert.deepEqual(paid.risk_report, report);
    // 作用：存出纳授权视图，不保存登录态、原件或其他单号。
    const sample = JSON.stringify(paid, null, 2);
    assert.ok(!/file_path|object_key|file_key|csrf|password|cookie|[a-z]:\\\\/i.test(sample));
    assert.ok(!sample.includes(manifest.history_request_id) && !sample.includes(rd.request_id));
    fs.writeFileSync(path.join(output, "paid-response.json"), sample + "\n", { flag: "wx" });
    assert.equal((await post(pathMain + "/pay", {})).status(), 403);
    assert.deepEqual((await read(pathMain)).approval_records.map((r) => r.actor), ["2001", "4001", "3001"]);
    await closeResult();
    await page.getByText(/已打款（2）/).click();
    await text(rid).waitFor();
    await shot("15-paid");
    passed("出纳审批和员工付款均 403，出纳付款成功，重复付款 403，仅一条付款记录");
    await logout();
    await login("1001", employee);
    await reconcile("paid", "done", 2000, "16-paid-budget");
    await finance.close();
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify(results, null, 2) + "\n");
    return;
  }

  step = "上传和 403";
  const file = path.join(directory, "tickets", manifest.tickets[0].file);
  await page.locator('input[type="file"]').setInputFiles(file);
  await page.getByPlaceholder("如：上海客户拜访往返高铁").fill("上海客户拜访往返高铁");
  await selectAdvance();
  // 作用：只在第一次上传去掉请求头，403 由真实后端返回。再次点击走未修改的浏览器请求。
  await page.route("**/api/reimburse", (route) =>
    route.continue({ headers: { ...route.request().headers(), "x-csrf-token": undefined } }), { times: 1 });
  await checkStatus("/api/reimburse", 403, submit);
  await page.getByText(/操作被拒绝.*CSRF/).waitFor();
  await shot("04-forbidden");
  step = "同步提交";
  const response = await checkStatus("/api/reimburse", 200, submit);
  const detail = await response.json();
  assert.equal(detail.tickets[0].invoice_input.employee_id, "1001");
  assert.equal(detail.advance_application.app_id, manifest.app_id);
  assert.equal(detail.total_amount, 528.5);
  results.request_id = detail.request_id;
  const request = "/api/requests/" + detail.request_id;
  const original = page.getByRole("link", { name: /查看原件/ });
  await text(detail.request_id).scrollIntoViewIfNeeded();
  await original.scrollIntoViewIfNeeded();
  await shot("05-submitted");
  passed("上传缺 CSRF 403，保留表单重发 200，关联申请 528.50 元");
  step = "原件";
  const [popup] = await Promise.all([context.waitForEvent("page"), original.click()]);
  await popup.waitForLoadState();
  assert.equal(new URL(popup.url()).origin, base);
  const originalUrl = popup.url();
  // 作用：下载响应逐字节比较。浏览器渲染 Windows 文本时会将 CRLF 规范为 LF。
  const source = fs.readFileSync(file);
  const preview = await context.request.get(originalUrl);
  assert.equal(preview.status(), 200);
  assert.ok((await preview.body()).equals(source));
  assert.equal((await popup.locator("body").innerText()).trim(), source.toString("utf8").replaceAll("\r\n", "\n").trim());
  await popup.close();
  passed("同源中文文件名原件新标签预览");
  step = "本人原件和任务范围";
  const empty = async (url) => {
    const response = await get(url);
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).length, 0);
  };
  await empty("/api/submissions");
  const wrongKey = history + "/originals/" + encodeURIComponent(detail.tickets[0].invoice_input.object_key);
  assert.equal((await get(wrongKey)).status(), 404);
  // 业务：同步演示库不产生任务，单独放入一条无主单的失败快照，读写仍经真实会话接口。
  const { DatabaseSync } = require("node:sqlite");
  const fixture = new DatabaseSync(path.join(directory, "flowinvoice.db"));
  const failed = "S06-FAILED";
  fixture.prepare("INSERT INTO submissions(request_id,snapshot,status,attempts,created_at,updated_at) " +
    "VALUES (?,?,'failed',3,?,?)").run(failed, JSON.stringify([{ employee_id: "1001" }]), manifest.date, manifest.date);
  fixture.close();
  const job = "/api/submissions/" + failed;
  assert.equal((await (await get(job)).json()).status, "failed");
  assert.equal((await get("/api/requests/" + failed)).status(), 404);
  passed("1001 空任务列表、无主单失败快照可查，同一员工跨单原件键 404");
  step = "同源标签页清理";
  const sibling = await context.newPage();
  await sibling.goto(base);
  await sibling.getByRole("menuitem", { name: "我的报销" }).click();
  await sibling.getByRole("button", { name: "查看详情" }).first().click();
  await sibling.locator(".ant-modal").waitFor();
  await page.bringToFront();
  await logout();
  await sibling.getByPlaceholder("请输入密码").waitFor();
  assert.equal(await sibling.locator(".ant-modal").count(), 0);
  await sibling.close();
  passed("同源另一标签随注销关闭旧详情并回登录页");
  assert.equal((await context.request.get(base + request)).status(), 401);
  assert.equal((await context.request.get(originalUrl)).status(), 401);
  await checkStatus("/api/auth/me", 401, () => page.reload());
  await field.waitFor();
  await shot("06-logout");
  passed("退出 204，详情、原件及刷新 me 401");

  await login("1002", employee);
  step = "A02 跨员工访问";
  for (const url of ["/api/requests", "/api/advances", "/api/submissions"]) {
    await empty(url);
    await empty(url + "?employee_id=1001");
  }
  await empty("/api/requests?status=in_review&approver_id=2001");
  assert.equal((await get(request)).status(), 404);
  assert.equal((await context.request.get(originalUrl)).status(), 404);
  assert.equal((await get(job)).status(), 404);
  const headers = { "X-CSRF-Token": (await (await get("/api/auth/me")).json()).csrf_token };
  assert.equal((await context.request.post(base + job + "/retry", { headers })).status(), 404);
  for (const link of [{ app_id: manifest.app_id }, { parent_request_id: detail.request_id }]) {
    const multipart = { ...link, file: { name: manifest.tickets[0].file, mimeType: "text/plain", buffer: source } };
    assert.equal((await context.request.post(base + "/api/reimburse", { headers, multipart })).status(), 404);
  }
  passed("A02 周八无筛选与指定张三、指定复核人列表均为空，详情、原件、关联申请或原单、任务查询和重试均 404");
  step = "切换账号";
  assert.equal(await page.getByPlaceholder("如：上海客户拜访往返高铁").inputValue(), "");
  assert.equal(await page.locator(".ant-upload-list-item").count(), 0);
  assert.ok(!(await page.locator("body").innerText()).includes(detail.request_id));
  step = "员工申请";
  await menu("事前申请").click();
  await text("暂无事前申请").waitFor();
  for (const id of ["start_date", "end_date"]) {
    const date = page.locator("#" + id);
    await date.fill(manifest.date);
    await date.press("Enter");
    assert.equal(await date.inputValue(), manifest.date);
  }
  await page.locator("#purpose").fill("研发出差");
  const created = await checkStatus("/api/advance", 200, () => button("创建申请").click());
  const application = await created.json();
  assert.equal(application.employee_id, "1002");
  await text(application.app_id).waitFor();
  await shot("07-advance");
  passed("周八创建事前申请，归属 1002");
  await menu("我的报销").click();
  await text("还没有报销单").waitFor();
  await shot("07-other-employee");
  passed("切换员工后无旧表单、文件、详情和列表");
  step = "会话到期";
  // 业务：只缩短本次随机新批次内周八的会话，轮询收到真实 401 后应卸载业务树。
  const db = new DatabaseSync(path.join(directory, "flowinvoice.db"));
  assert.equal(db.prepare("UPDATE auth_sessions SET expires_at=0 WHERE employee_id='1002'").run().changes, 1);
  db.close();
  await text("登录已失效，请重新登录").waitFor();
  await shot("08-expired");
  let polls = 0;
  page.on("request", (r) => { if (r.url().includes("employee_id=1002")) polls++; });
  await wait(5300);
  assert.equal(polls, 0);
  passed("真实过期后轮询 401，回登录并停止轮询");

  await login("2001", ["审批中心"]);
  step = "复核人待办";
  assert.equal((await context.request.get(originalUrl)).status(), 200);
  assert.equal((await get(job)).status(), 404);
  await button("查看并处理").first().click();
  const approve = button(/批\s*准/);
  await approve.scrollIntoViewIfNeeded();
  await page.locator(".ant-modal textarea").fill("确认模拟票据");
  await shot("09-review");
  assert.ok(await approve.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return document.elementFromPoint(box.x + 5, box.bottom - 3)?.closest("button") === el;
  }));
  const approved = await checkStatus(request + "/decide", 200, () => approve.click());
  assert.equal((await approved.json()).decision.actor, "2001");
  assert.equal((await get(request)).status(), 200);
  assert.ok((await (await get("/api/requests?status=approved")).json()).some((r) => r.request_id === detail.request_id));
  await empty("/api/requests?approver_id=2001");
  passed("李四待办原件 200、任务 404，批准后可查已处理单且待办为空");
  await closeResult();
  await page.locator(".ant-modal").waitFor({ state: "hidden" });
  await logout();
  await login("4001", ["审批中心"]);
  assert.equal((await get(request)).status(), 404);
  assert.equal((await context.request.get(originalUrl)).status(), 404);
  await text("暂无待办").waitFor();
  await shot("10-leader");
  await logout();
  await login("2003", ["审批中心"]);
  assert.equal((await get(request)).status(), 404);
  await empty("/api/requests?employee_id=1001");
  await text("暂无待办").waitFor();
  await logout();
  await login("3001", ["出纳端"]);
  assert.equal((await context.request.get(originalUrl)).status(), 404);
  assert.ok(!(await (await get(request)).text()).includes("object_key"));
  passed("未参与审批的孙七、吴九查单 404，赵六可见待付单但无原件键且下载 404");
  await page.getByText(/已打款（1）/).waitFor();
  await shot("11-cashier");
  step = "确认模拟付款";
  await button(/查\s*看/).first().click();
  const pay = button("确认模拟打款");
  await pay.scrollIntoViewIfNeeded();
  assert.equal(await page.getByRole("link", { name: /查看原件/ }).count(), 0);
  const paid = await checkStatus(request + "/pay", 200, () => pay.click());
  assert.equal((await paid.json()).payment.actor, "3001");
  await closeResult();
  await page.getByText(/已打款（2）/).waitFor();
  passed("李四复核和赵六确认模拟付款，操作记录为 2001/3001");
  await logout();
  // 作用：独立验证前端异步分支。仅模拟受理和任务状态，单据详情仍由真实接口读取。
  await login("1001", employee);
  step = "前端 202 兼容";
  const task = "/api/submissions/" + detail.request_id;
  let queries = 0;
  await page.route("**/api/reimburse", (route) =>
    route.fulfill({ status: 202, json: { request_id: detail.request_id, status: "pending" } }));
  await page.route("**" + task, (route) => {
    queries++;
    return route.fulfill({ json: { request_id: detail.request_id, status: queries === 2 ? "succeeded" : "pending" } });
  });
  await page.locator('input[type="file"]').setInputFiles(file);
  await selectAdvance();
  await checkStatus("/api/reimburse", 202, submit);
  await text("正在提交报销（异步后台处理）").waitFor();
  await text(detail.request_id).waitFor();
  await original.waitFor();
  assert.equal(queries, 2);
  await menu("工作台").click();
  await button("提交报销").click();
  await page.locator('input[type="file"]').setInputFiles(file);
  await selectAdvance();
  await checkStatus("/api/reimburse", 202, submit);
  await text("正在提交报销（异步后台处理）").waitFor();
  await logout();
  const stopped = queries;
  await wait(2400);
  assert.equal(queries, stopped);
  // 作用：仅异步兼容用例替代受理与轮询，后续状态和预算必须来自真实业务接口。
  await page.unroute("**/api/reimburse");
  await page.unroute("**" + task);
  passed("前端模拟 202、pending、succeeded，真实详情回读，处理中退出停止轮询");
  // 业务：同批追加机票、住宿和历史重复票。前一笔已付 528.50，加本次批准 1,471.50 后应超预算 200 元。
  await login("1001", employee);
  step = "多票及状态";
  await page.locator('input[type="file"]').setInputFiles(
    manifest.tickets.slice(1).map((ticket) => path.join(directory, "tickets", ticket.file)));
  await selectAdvance();
  const multi = await (await checkStatus("/api/reimburse", 200, submit)).json();
  assert.equal(multi.total_amount, 1471.5);
  assert.equal(multi.rejected.length, 1);
  results.multi_id = multi.request_id;
  const tag = (label) => page.locator(".status").filter({ hasText: label }).first();
  async function checkTag(label) {
    const element = tag(label);
    await element.locator("svg").waitFor();
    return element.evaluate((node) => getComputedStyle(node).color);
  }
  const colors = new Set();
  for (const label of ["拒收", "需批注", "通过"]) colors.add(await checkTag(label));
  await tag("拒收").evaluate((node) => node.scrollIntoView({ block: "center" }));
  await shot("12-rejected");
  await tag("需批注").evaluate((node) => node.scrollIntoView({ block: "center" }));
  await shot("13-checks");
  await logout();
  await login("2001", ["审批中心"]);
  await button("查看并处理").first().click();
  await page.locator(".ant-modal textarea").fill("已核对住宿与出差预算，批准超额部分");
  const decision = await checkStatus("/api/requests/" + multi.request_id + "/decide", 200, () => approve.click());
  assert.equal((await decision.json()).status, "approved");
  await closeResult();
  await page.locator(".ant-modal").waitFor({ state: "hidden" });
  await logout();

  await login("1001", employee);
  step = "申报差异提示";
  // 作用：复制票面到内存并换新模拟票号，原文件保持不变。单票申报与实际金额不同，触发既有提示。
  await page.locator('input[type="file"]').setInputFiles({
    name: "回程交通.txt", mimeType: "text/plain",
    buffer: Buffer.from(source.toString("utf8").replace(manifest.tickets[0].invoice_no, manifest.batch + "-E")),
  });
  await page.getByText("直接报销（未做事前申请）").click();
  await page.locator("#declared_amount").fill("600");
  await checkStatus("/api/reimburse", 200, submit);
  colors.add(await checkTag("提示"));
  assert.equal(colors.size, 4);
  await tag("提示").evaluate((node) => node.scrollIntoView({ block: "center" }));
  await shot("14-notice");
  passed("真实多票与单票，拒收、需批注、通过、提示各有图标、文字和不同颜色");
  await logout();

  // 作用：同一真实会话内切换尺寸，检查键盘入口和表格本身的滚动范围。
  for (const [width, height] of [[1366, 768], [1920, 1080], [390, 844]]) {
    const mobile = width === 390;
    const size = width + "x" + height;
    step = size + " 登录及导航";
    await page.setViewportSize({ width, height });
    await shot(size + "-login");
    await login("1001", employee);
    await page.getByRole("heading", { name: "提交报销" }).waitFor();
    if (mobile) {
      await page.keyboard.press("Escape");
      await page.locator(".ant-drawer").waitFor({ state: "hidden" });
      await shot(size + "-submit");
      await button("打开菜单").press("Enter");
      await menu("提交报销").waitFor();
      // 作用：抽屉挂载时仍在屏幕外，等菜单项可点击再保存完整展开的证据。
      await menu("提交报销").click({ trial: true });
      await page.locator(".nav-drawer .run-mode").waitFor();
      await shot(size + "-menu");
    } else {
      await button("收起菜单").press("Enter");
      await page.locator(".ant-layout-sider-collapsed").waitFor();
      await shot(size + "-collapsed");
      await button("展开菜单").press("Enter");
      await page.locator(".ant-layout-sider-collapsed").waitFor({ state: "detached" });
    }
    step = size + " 键盘进入列表";
    await menu("提交报销").press("ArrowDown");
    await page.locator(".ant-menu-item:focus").filter({ hasText: "我的报销" }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "我的报销" }).waitFor();
    await text(multi.request_id).waitFor();
    if (mobile) await page.locator(".ant-drawer").waitFor({ state: "hidden" });
    const amount = page.locator(".ant-table .money").filter({ hasText: "¥1,471.50" });
    assert.equal(await amount.evaluate((node) => getComputedStyle(node).textAlign), "right");
    await shot(size + "-list");
    if (mobile) {
      const scroller = page.locator(".ant-table-content");
      assert.ok(await scroller.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
        return el.scrollLeft > 0 && window.scrollX === 0;
      }));
      await shot(size + "-scroll");
      await button("查看详情").first().press("Enter");
      await page.getByRole("dialog").waitFor();
      // 作用：弹窗动画开始时遮罩已显示，等待正文与关闭按钮可交互再截图和按 Esc。
      await page.locator(".ant-modal-close").click({ trial: true });
      await page.locator(".ant-modal-close").focus();
      await shot(size + "-detail");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await button("打开菜单").click();
    }
    step = size + " 键盘进入申请";
    await page.locator(".ant-menu-item-selected").filter({ hasText: "我的报销" }).waitFor();
    await menu("我的报销").press("ArrowDown");
    await page.locator(".ant-menu-item:focus").filter({ hasText: "事前申请" }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "事前申请" }).waitFor();
    if (mobile) await page.locator(".ant-drawer").waitFor({ state: "hidden" });
    const balance = page.locator(".budget .over");
    await balance.waitFor();
    assert.ok((await balance.textContent()).includes("¥-200.00"));
    await text("已超预算 200.00 元").waitFor();
    await shot(size + "-advance");
    step = size + " 键盘表单";
    await page.locator("#estimated_amount").press("Control+a");
    await page.keyboard.type("1234.56");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("#purpose").evaluate((el) => el === document.activeElement), true);
    await page.keyboard.insertText("出差申请键盘检查");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await text("请选择开始日期").waitFor();
    assert.equal(await page.locator("#estimated_amount").inputValue(), "1234.56");
    await shot(size + "-validation");
    if (mobile) {
      await button("打开菜单").click();
      await page.locator(".ant-menu-item-selected").filter({ hasText: "事前申请" }).waitFor();
      await menu("提交报销").click();
      await page.locator(".ant-drawer").waitFor({ state: "hidden" });
      await page.locator(".ant-select-selector").click();
      await page.locator(".ant-select-item-option").filter({ hasText: manifest.app_id }).click();
      await page.locator(".ant-select-selection-item .over").waitFor();
      await page.locator(".ant-select-dropdown").waitFor({ state: "hidden" });
      await page.locator(".ant-select-selection-item").evaluate((el) => el.scrollIntoView({ block: "center" }));
      assert.ok(await page.locator(".ant-select-selection-item").evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
      await shot(size + "-selection");
    } else {
      await page.locator(".ant-menu-item-selected").filter({ hasText: "事前申请" }).waitFor();
    }
    await logout();
    passed(size + " 登录、导航、列表、申请、键盘校验、金额和负余额、退出及页面宽度");
  }
  // 业务：非员工账号在大屏和抽屉中也只能进入各自的队列。
  for (const [width, height] of [[1920, 1080], [390, 844]]) {
    await page.setViewportSize({ width, height });
    for (const id of ["2001", "4001", "3001"]) {
      const finance = id === "3001";
      await login(id, [finance ? "出纳端" : "审批中心"]);
      if (width === 390) {
        await page.keyboard.press("Escape");
        await page.locator(".ant-drawer").waitFor({ state: "hidden" });
      }
      if (id === "4001") await text("暂无待办").waitFor();
      else await button(finance ? "查看" : "查看并处理").first().waitFor();
      await shot(width + "x" + height + "-" + id);
      await logout();
    }
  }
  assert.deepEqual(errors, []);
  passed("三种视口四角色的权限菜单、标题与退出，未捕获页面脚本异常或外部 HTTP 请求");
  fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify(results, null, 2) + "\n");
}

async function main() {
  const dev = process.argv[2] === "--dev";
  const build = path.resolve(process.argv[2]);
  if (!dev) assert.ok(fs.existsSync(path.join(build, "index.html")));
  for (const port of [5173, 8000]) {
    const probe = require("node:net").createServer();
    await new Promise((resolve, reject) => probe.once("error", reject).listen(port, "127.0.0.1", resolve));
    probe.close();
  }
  const name = (settings ? "s16-13-" : messages ? "s16-12-" : chat ? "s16-11-" : reports ? "s16-09-" : delivery ? "s16-07-" : organization ? "s16-org-" : users ? "s16-users-" : rehearsal ? "s14-show-" : "s13-browser-") + randomBytes(5).toString("hex");
  const seed = ["-m", "scripts.seed_demo"];
  // 作用：只通过 stdin 传入进程内随机口令，禁止输出请求正文、Cookie 和请求头。
  const created = spawnSync(python, upgrade ? ["-m", "qa.delivery_upgrade", "paid", name] :
    [...seed, "--batch", name, "--with-accounts", ...(dashboard || chat ? ["--with-dashboard"] : [])],
    { env, windowsHide: true, input: password + "\n" });
  assert.equal(created.status, 0);
  const root = ".flowinvoice/batches";
  const batches = fs.readdirSync(root).filter((dir) => dir.endsWith("-" + name));
  assert.equal(batches.length, 1);
  const batch = batches[0];
  const evidence = path.resolve(settings ? "output/playwright/s16-13" : messages ? "output/playwright/s16-12" : chat ? "output/playwright/s16-11" : reports ? "output/playwright/s16-09" : delivery ? "output/playwright/s16-07" : audit ? "output/playwright/s16-06" : organization ? "output/playwright/s16-05" : users ? "output/playwright/s16-04" : rehearsal ? "output/playwright/s14" : "output/playwright/s13");
  fs.mkdirSync(evidence, { recursive: true });
  const output = path.join(evidence, batch);
  fs.mkdirSync(output); // 作用：同名证据目录必须拒绝覆盖。
  console.log(batch);
  const adminPassword = randomBytes(24).toString("hex");
  if (users || chat || settings) {
    // 作用：复用首位管理员初始化服务，仅在刚创建的批次中从匿名管道传入口令。
    const setup = spawnSync(python, ["-c", [
      "import sys",
      "from app.shared.access import AccessService",
      "from app.adapters.storage import SqliteStorage",
      "import secrets, sqlite3",
      "service = AccessService(SqliteStorage(sys.argv[1]))",
      "assert service.initialize_admin(input()) == 'created'",
      ...(delivery ? [
        "with sqlite3.connect(sys.argv[1]) as db:",
        "    def accounts(): return db.execute('SELECT * FROM auth_accounts JOIN account_roles USING(employee_id) ORDER BY employee_id, role_code').fetchall()",
        "    before = accounts()",
        "    assert service.initialize_admin(secrets.token_hex(24)) == 'unchanged'",
        "    assert accounts() == before",
      ] : []),
    ].join("\n"), path.resolve(root, batch, "flowinvoice.db")], { env, windowsHide: true, input: adminPassword + "\n" });
    assert.equal(setup.status, 0);
  }
  const start = (blocked = false) => spawn(python, [
    ...(boundary || blocked ? ["-m", "qa.assistant_disconnected"] : seed),
    ...(boundary ? ["--boundary"] : []), "--serve", batch, "--port", "8000",
    ...(online && !blocked ? ["--assistant-online"] : []),
  ], chat && blocked ? { ...options, env: { ...env, FLOWINVOICE_LLM_DAILY_CALLS: "1" } } : options);
  let api = start();
  async function restart(blocked = false) {
    // 作用：只结束本脚本创建的服务，等待退出后在同一新批恢复检查点。
    const before = api.pid;
    const stopped = require("node:events").once(api, "exit");
    assert.ok(api.kill());
    await stopped;
    api = start(blocked);
    // 作用：重启对账使用公开的本地就绪探针，避免匿名 me 的真实 401 增加一条拒绝审计。
    if (delivery) await ready(api, "http://127.0.0.1:8000/openapi.json", 200);
    else await ready(api, "http://127.0.0.1:8000/api/auth/me", 401);
    return { before, after: api.pid };
  }
  const host = ["--host", "127.0.0.1", "--port", "5173", "--strictPort"];
  const web = dev
    ? spawn("npm.cmd --prefix frontend run dev -- --host 127.0.0.1 --port 5173 --strictPort", { ...options, shell: true })
    : spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--outDir", build, ...host],
        { ...options, cwd: "frontend" });
  let browser;
  try {
    step = "本地服务启动";
    await ready(api, "http://127.0.0.1:8000/api/auth/me", 401);
    await ready(web, base + "/api/auth/me", 401);
    browser = await chromium.launch({ env, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      args: boundary || rehearsal || users || reports || chat || messages || settings ? ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--no-proxy-server"] : [] });
    if (audit && dashboard) await verify(browser, path.resolve(root, batch), output, restart);
    if (users) return await require("./browser_users.cjs")({
      browser, base, output, restart, adminPassword, organization, audit, password, delivery, upgrade, directory: path.resolve(root, batch),
      step: value => { step = value; },
    });
    await verify(browser, path.resolve(root, batch), output, restart, chat || settings ? adminPassword : undefined);
  } finally {
    // 作用：Windows 的 npm.cmd 启动子进程，结束本次创建的开发服务及其 Vite 子进程。
    if (dev && web.exitCode === null) spawnSync("taskkill", ["/PID", String(web.pid), "/T", "/F"], options);
    else web.kill();
    api.kill();
    await browser?.close();
  }
}

main().catch((error) => {
  if (rehearsal) console.error(error.message.match(/net::ERR_[A-Z_]+/)?.[0] ?? "S14");
  // 作用：浏览器原始异常可能包含表单值，只输出失败阶段与代码位置。
  console.error(step, error.name, error.stack.split("\n").filter((line) => /browser_(settings|messages|chat|audit|organization|users|session|workbench|detail|assistant|dashboard|rehearsal)\.cjs/.test(line)));
  process.exitCode = 1;
});
