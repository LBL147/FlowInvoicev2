// S16-04：真实页面操作，两套独立 Cookie，证据只含遮罩截图和断言摘要。
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

module.exports = async function verifyUsers({ browser, base, output, restart, adminPassword, directory, step, organization, audit, password, delivery, upgrade }) {
  const secret = () => randomBytes(20).toString("hex");
  const id = randomBytes(32).toString("hex");
  const first = secret(), second = secret(), third = secret(), opened = secret();
  const checks = [], errors = [];
  const button = (page, name) => page.getByRole("button", { name, exact: true })
    .or(page.locator("button").filter({ hasText: new RegExp("^" + name + "$") }));
  const field = (scope, name) => scope.locator('input[id="' + name + '"], input[id="profile_' + name + '"]');
  const modal = page => page.getByRole("dialog");
  const row = key => admin.getByRole("row").filter({ hasText: key });
  const visible = locator => locator.waitFor({ state: "visible" });
  const text = (page, label) => page.getByText(label, { exact: true });
  const db = new DatabaseSync(path.join(directory, "flowinvoice.db"), { readOnly: true });
  const history = () => db.prepare("SELECT request_id, status, state_json FROM requests ORDER BY request_id").all();
  const before = history();
  assert.ok(before.some(r => r.status === "paid"));

  let restarting = false;
  const outages = [];
  const restartService = restart;
  restart = async () => {
    restarting = true;
    try { return await restartService(); }
    finally { restarting = false; }
  };
  async function device() {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: "zh-CN", reducedMotion: "reduce" });
    await context.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    page.on("pageerror", e => errors.push(e.name));
    // 作用：浏览器会为预期的拒绝响应打印资源加载失败，网络状态另行核对，不保存异常正文。
    function unexpected(code) {
      errors.push(code);
      console.error("browser event", code);
    }
    page.on("console", message => {
      if (message.type() === "error" && !message.text().startsWith("Failed to load resource:")) unexpected("console");
    });
    // 作用：本地 API 重启时 Vite 可能对后台轮询返回 500。仅将该窗口内的 GET 单列。
    function failed(request, code) {
      const endpoint = new URL(request.url()).pathname;
      if (restarting && request.method() === "GET" && endpoint.startsWith("/api/")) {
        outages.push(code);
        return;
      }
      unexpected(code);
    }
    page.on("response", r => {
      if (r.status() >= 500 && !(audit && r.status() === 503 && new URL(r.url()).pathname === "/api/admin/audit"))
        failed(r.request(), r.status());
    });
    page.on("requestfailed", r => {
      const code = r.failure()?.errorText;
      if (code !== "net::ERR_ABORTED") failed(r, /^net::ERR_[A-Z_]+$/.test(code) ? code : "network");
    });
    await page.goto(base);
    return page;
  }
  async function shot(page, title) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, title + ".png"), fullPage: true,
      mask: [page.locator("input[type=password], input[autocomplete*=password], .identity, .user-target"),
        page.locator("tbody td:first-child"), page.locator('input[id$="employee_id"],input[id$="username"]'),
        page.getByText(id, { exact: false })], maskColor: "#c7d2df" });
  }
  async function login(page, username, password, valid = true) {
    await page.getByPlaceholder("请输入工号").fill(username);
    await page.getByPlaceholder("请输入密码").fill(password);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/auth/login")), button(page, "登录").click(),
    ]);
    assert.equal(response.status(), valid ? 200 : 401);
    if (valid) await visible(button(page, "修改密码"));
    else {
      await visible(text(page, "账号或口令错误"));
      assert.ok(!(await page.getByPlaceholder("请输入密码").inputValue()));
    }
  }
  async function choose(page, scope, name, label) {
    await field(scope, name).locator('xpath=ancestor::div[contains(@class,"ant-select-selector")]').click();
    await page.locator(".ant-select-dropdown:visible .ant-select-item-option-content").getByText(label, { exact: true }).click();
  }
  async function setPassword(page, password) {
    await field(modal(page), "password").fill(password);
    await field(modal(page), "confirmation").fill(password);
  }
  async function confirm(page, action, rejection) {
    const dialog = modal(page);
    await button(dialog, action === "保存" ? action : "确认" + action).click();
    if (rejection) return visible(text(dialog, rejection));
    await dialog.waitFor({ state: "hidden" });
  }
  async function add(employeeId = id, initial = first) {
    await button(admin, "新增员工").click();
    const dialog = modal(admin);
    await field(dialog, "employee_id").fill(employeeId);
    await field(dialog, "name").fill("测试员工");
    await choose(admin, dialog, "dept", "研发部");
    await choose(admin, dialog, "manager", "吴九 · 2003");
    await setPassword(admin, initial);
  }

  step("管理员登录与权限菜单");
  const admin = await device();
  const employee = await device();
  await login(admin, "9001", adminPassword);
  await visible(row("9001"));
  await visible(text(admin.locator("nav"), "系统管理"));
  assert.deepEqual(await admin.getByRole("menuitem").allTextContents(),
    ["用户管理", "部门管理", "角色与权限", "审批指派", "系统设置", "审计日志"]);
  if (audit) return require("./browser_audit.cjs")({
    admin, employee, base, output, restart, step, password, errors, db, id, add, modal, button, visible, row,
    text, device, login, choose, confirm, secret, outages,
  });
  if (organization) return require("./browser_organization.cjs")({
    admin, employee, base, directory, output, restart, step, password, errors, outages, db, before, history, delivery, upgrade,
    button, field, modal, visible, row, text, device, login, choose, setPassword, confirm, secret,
  });
  checks.push("管理员仅系统管理");
  step("新建与重复工号");
  await add();
  await confirm(admin, "新增员工");
  await visible(row(id));
  await add();
  await confirm(admin, "新增员工", "工号已存在，请在原档案上操作");
  await shot(admin, "01-duplicate");
  await button(modal(admin), "取消").click();
  checks.push("新建及重复工号拒绝");

  step("编辑与四条件检索");
  await button(row(id), "编辑").click();
  await field(modal(admin), "name").fill("测试专员");
  await choose(admin, modal(admin), "dept", "销售部");
  await choose(admin, modal(admin), "manager", "李四 · 2001");
  await confirm(admin, "保存");
  await visible(text(row(id), "测试专员"));
  const filters = admin.locator(".users-filters");
  await field(filters, "employee_id").fill(id.slice(0, 5));
  await field(filters, "name").fill("专员");
  await choose(admin, filters, "dept", "销售部");
  await choose(admin, filters, "status", "已启用");
  await button(filters, "查询").click();
  await row("9001").waitFor({ state: "hidden" });
  await visible(text(row(id), "李四"));
  assert.equal(await admin.locator("tbody tr[data-row-key]").count(), 1);
  await shot(admin, "02-filter");
  await field(filters, "name").fill("无匹配姓名");
  await button(filters, "查询").click();
  await visible(text(admin, "没有符合条件的员工"));
  await button(filters, "重置").click();
  await visible(row("9001"));
  checks.push("编辑姓名部门上级，组合检索与清空");
  step("最后管理员保护");
  await button(row("9001"), "停用").click();
  await confirm(admin, "停用账号", "不能停用最后一个可用管理员");
  await shot(admin, "03-admin-guard");
  await button(modal(admin), "取消").click();
  checks.push("最后管理员不可停用");

  step("新员工登录和个人改密");
  await login(employee, id, first);
  assert.equal(await employee.getByRole("menuitem", { name: "用户管理" }).count(), 0);
  await button(employee, "修改密码").click();
  await field(modal(employee), "current_password").fill(secret());
  await setPassword(employee, second);
  await field(modal(employee), "confirmation").fill(secret());
  await confirm(employee, "修改密码", "两次输入的密码不一致");
  await field(modal(employee), "confirmation").fill(second);
  await confirm(employee, "修改密码", "当前密码不正确");
  await field(modal(employee), "current_password").fill(first);
  await confirm(employee, "修改密码");
  await visible(text(employee, "密码已修改，请使用新密码登录"));
  await shot(employee, "04-changed");
  await login(employee, id, first, false);
  await login(employee, id, second);
  checks.push("员工无管理入口，确认不一致、错误原密拒绝，改密后旧密无效新密可登录");

  step("重置并验证下线");
  await button(row(id), "重置密码").click();
  await setPassword(admin, third);
  await confirm(admin, "重置密码");
  await employee.reload();
  await visible(button(employee, "登录"));
  await login(employee, id, second, false);
  await login(employee, id, third);
  checks.push("管理员重置后旧会话、旧密失效，新密可登录");
  step("停用并重启");
  await button(row(id), "停用").click();
  await confirm(admin, "停用账号");
  await visible(text(row(id), "已停用"));
  await restart();
  await admin.reload();
  await visible(text(row(id), "已停用"));
  await visible(text(row(id), "测试专员"));
  await visible(text(row(id), "李四"));
  await employee.reload();
  await visible(button(employee, "登录"));
  await login(employee, id, third, false);
  await shot(employee, "05-disabled");
  checks.push("重启后编辑、停用持久化，旧会话与登录均拒绝");

  step("启用与旧会话复验");
  await button(row(id), "启用").click();
  await confirm(admin, "启用账号");
  await visible(text(row(id), "已启用"));
  await employee.reload();
  await visible(button(employee, "登录"));
  await login(employee, id, third);
  checks.push("启用不复活旧会话，重新登录成功");

  step("管理员从会话接口主动下线");
  const csrf = (await (await admin.request.get(base + "/api/auth/me")).json()).csrf_token;
  const revoked = await admin.request.post(base + "/api/admin/sessions/revoke", {
    headers: { "X-CSRF-Token": csrf }, data: { employee_id: id },
  });
  assert.equal(revoked.status(), 200);
  assert.equal((await revoked.json()).revoked, 1);
  assert.equal((await employee.request.get(base + "/api/auth/me")).status(), 401);
  await visible(button(employee, "登录"));
  await login(employee, id, third);
  checks.push("主动撤销会话后旧请求 401，页面自动卸载，重新登录正常");

  step("已有档案开通与移动端");
  await button(row("2002"), "开通账号").click();
  await choose(admin, modal(admin), "manager", "李四 · 2001");
  await setPassword(admin, opened);
  await confirm(admin, "开通账号");
  await visible(text(row("2002"), "已启用"));
  await restart();
  await admin.reload();
  await visible(text(row("2002"), "已启用"));
  await visible(text(row(id), "已启用"));
  await shot(admin, "06-directory");
  await admin.setViewportSize({ width: 390, height: 844 });
  await visible(button(admin, "打开菜单"));
  await visible(text(admin, "横滑表格查看操作"));
  await shot(admin, "07-mobile");
  assert.ok(await admin.locator(".ant-table-content").evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft > 0;
  }));
  await button(row(id), "编辑").click();
  await visible(modal(admin));
  await admin.keyboard.press("Escape");
  await modal(admin).waitFor({ state: "hidden" });
  await button(admin, "新增员工").click();
  await visible(modal(admin));
  await admin.keyboard.press("Escape");
  await modal(admin).waitFor({ state: "hidden" });
  await button(employee, "退出登录").click();
  await login(await device(), "2002", opened);
  checks.push("第二次重启保留启用、原档开户可登录，窄屏无整页溢出，Esc 关闭");

  step("审计和历史比对");
  const rows = db.prepare("SELECT action, actor, target, result, summary FROM auth_audit").all();
  assert.equal(rows.filter(r => r.action === "sessions.revoke" && r.actor === "9001" && r.target === id
    && r.result === "success").length, 1);
  const changes = rows.filter(r => r.action.startsWith("user.") || r.action === "password.change");
  const expected = ["user.create", "user.edit", "password.change", "user.reset", "user.disable", "user.enable", "user.open"];
  assert.deepEqual(changes.map(r => r.action), expected);
  assert.ok(changes.every(r => r.result === "success" && r.actor === (r.action === "password.change" ? id : "9001")
    && r.target === (r.action === "user.open" ? "2002" : id)));
  assert.ok(![adminPassword, first, second, third, opened, "argon2", "csrf_token", "token_digest"].some(v => JSON.stringify(rows).includes(v)));
  assert.ok(JSON.stringify(history()) === JSON.stringify(before));
  db.close();
  assert.equal(errors.length, 0);
  checks.push("七次成功变更各一条脱敏审计，原单快照未变，页面无异常");
  fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify({
    batch: path.basename(directory), build: path.basename(process.argv[2]), chromium: browser.version(), checks, actions: expected, outages,
  }, null, 2));
  console.log("PASS", checks.length, "browser checks");
};
