// S16-06：在本机隔离服务中浏览器操作，响应只在内存核对。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function verifyAudit({
  admin, employee, base, output, restart, step, password, errors, db, id, add, modal, button, visible, row,
  text, device, login, choose, confirm, secret, outages,
}) {
  const checks = [];
  const endpoint = "/api/admin/audit";
  const menu = (page, name) => page.getByRole("menuitem", { name, exact: true });
  const form = admin.locator(".audit-filters");
  const rows = admin.locator(".audit-card tbody tr[data-row-key]");
  const field = key => form.locator("#" + key);
  const title = name => visible(admin.getByRole("heading", { name, exact: true }));
  const query = () => button(admin, "查询").click();
  const reset = () => button(admin, "重置").click();
  const dialog = modal(admin);
  async function shot(label) {
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await admin.screenshot({ path: path.join(output, "audit-" + label + ".png"),
      mask: label === "drawer" ? [admin.locator(".identity, .audit-card")] :
        [admin.locator(".identity, #actor, #target, .audit-card td.audit-person, .audit-detail tr:nth-child(2), .audit-detail tr:nth-child(3)")],
      maskColor: "#d4dfe6" });
  }
  async function load(run) {
    const [response] = await Promise.all([
      admin.waitForResponse(r => r.url().includes(endpoint + "?") && r.status() === 200), run(),
    ]);
    const data = await response.json();
    assert.ok(!/argon2|csrf|token_digest|cookie|api_key|original|state_json|password_hash|session_id/i.test(JSON.stringify(data)));
    if (data.total) await visible(rows.first());
    return data;
  }
  async function role(key, label) {
    await button(row(key), "角色").click();
    await choose(admin, dialog, "role-code", label);
    await confirm(admin, label.slice(0, 2));
  }
  async function select(key, label) {
    await field(key).locator("xpath=ancestor::div[contains(@class,'ant-select-selector')]").click();
    await admin.locator(".ant-select-dropdown:visible .ant-select-item-option-content").getByText(label, { exact: true }).click();
  }
  step("实际授予、停用、最后管理员拒绝");
  await add();
  await confirm(admin, "新增员工");
  await role(id, "授予复核人");
  await button(row(id), "停用").click();
  await confirm(admin, "停用账号");
  await button(row("9001"), "停用").click();
  await confirm(admin, "停用账号", "不能停用最后一个可用管理员");
  await admin.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  for (const label of ["部门管理", "角色与权限", "审批指派"]) {
    await menu(admin, label).click();
    await title(label);
  }
  await load(() => menu(admin, "审计日志").press("Enter"));
  await title("审计日志");
  await visible(admin.locator(".ant-menu-item-selected").getByText("审计日志"));
  await load(() => admin.reload());
  await title("审计日志");
  for (const [action, label, target, result, reason] of [
    ["role.grant", "授予角色", id, "success", "授予复核人"],
    ["user.disable", "停用账号", id, "success", "停用账号并撤销会话"],
    ["access", "访问与规则校验", "9001", "denied", "不能停用最后一个可用管理员"],
  ]) {
    step("核对 " + label);
    await field("actor").fill("9001");
    await field("target").fill(target);
    await select("action", label);
    await select("result", result === "success" ? "成功" : "拒绝");
    const data = await load(query);
    assert.equal(data.total, 1);
    const entry = data.items[0];
    const source = db.prepare("SELECT occurred_at FROM auth_audit WHERE action=? AND actor='9001' AND target=? AND result=?")
      .get(action, target, result);
    assert.equal(Date.parse(entry.time.replace(" ", "T") + "+08:00"), source.occurred_at * 1000);
    for (const value of [target, label, reason, entry.time, data.results[result]]) assert.ok((await rows.innerText()).includes(value));
    assert.equal(entry.actor, "9001");
    await shot(action);
    await load(reset);
  }
  checks.push("五入口、选中、刷新、授权、停用和拒绝，逐项核对操作时间、双方工号、结果及原因");

  step("独立业务身份与管理边界");
  for (const key of ["1001", "1002", "2001", "2003", "3001", "4001"]) {
    const page = key === "1001" ? employee : await device();
    await login(page, key, password);
    await visible(menu(page, "工作台"));
    assert.equal(await menu(page, "审计日志").count(), 0);
    assert.equal(await page.locator("nav").getByText("系统管理").count(), 0);
    assert.equal((await page.request.get(base + endpoint + "?target=9001&size=100")).status(), 403);
    if (page !== employee) await page.context().close();
  }
  await menu(admin, "用户管理").click();
  await role("1001", "授予系统管理员");
  await visible(menu(employee, "审计日志"));
  await visible(menu(employee, "我的报销"));
  await menu(employee, "审计日志").click();
  await visible(employee.locator(".audit-card tbody tr[data-row-key]").first());
  await role("1001", "撤销系统管理员");
  assert.equal((await employee.request.get(base + endpoint)).status(), 403);
  await employee.locator(".audit-card").waitFor({ state: "detached" });
  assert.equal(await menu(employee, "用户管理").count(), 0);
  await visible(menu(employee, "我的报销"));
  checks.push("六业务账号隔离，审计拒绝，多角色增撤即时生效及原页面卸载");

  step("重启和业务实绩");
  await restart();
  await admin.reload();
  await visible(text(row(id), "已停用"));
  await load(() => menu(admin, "审计日志").click());
  const file = path.join(output, "checks.json");
  if (fs.existsSync(file)) {
    const bill = JSON.parse(fs.readFileSync(file)).request_id;
    const actual = db.prepare("SELECT actor, decision, time FROM approval_records WHERE request_id=? ORDER BY id").all(bill);
    assert.deepEqual(actual.map(r => r.actor), ["2001", "4001", "3001"]);
    for (const [i, label] of ["复核批准", "终审批准", "模拟付款"].entries()) {
      await select("action", label);
      const records = (await load(query)).items.filter(r => r.bill === bill);
      assert.equal(records.length, 1);
      assert.equal(records[0].actor, actual[i].actor);
      assert.equal(records[0].target, "1001");
      assert.equal(records[0].source, i === 2 ? "付款实绩" : "审批实绩");
      assert.equal(Date.parse(records[0].time.replace(" ", "T") + "+08:00"), Date.parse(actual[i].time));
      await visible(rows.filter({ hasText: bill }));
      if (i === 2) await shot("payment");
    }
    await load(reset);
    checks.push("固定四票三条业务实绩、时间、工号、单号与来源无重复");
  }

  for (const [width, height] of [[390, 844], [1366, 768]]) {
    step(width + " 菜单、筛选和空态");
    await admin.setViewportSize({ width, height });
    if (width === 390) {
      await button(admin, "打开菜单").press("Enter");
      await visible(menu(admin, "审计日志"));
      await shot("drawer");
      await admin.keyboard.press("Escape");
      await visible(admin.locator('button[aria-label="打开菜单"]:focus'));
      await button(admin, "打开菜单").click();
      await menu(admin, "部门管理").click();
      await title("部门管理");
      await button(admin, "打开菜单").click();
      await load(() => menu(admin, "审计日志").press("Enter"));
      await admin.locator(".nav-drawer .ant-drawer-content").waitFor({ state: "hidden" });
    }
    const latest = (await load(() => button(admin.locator(".audit-card"), "刷新").click())).items[0].time.slice(0, 10);
    await field("start").fill(latest);
    await field("end").fill(latest);
    await field("actor").fill("z".repeat(64));
    assert.equal((await load(() => field("actor").press("Enter"))).total, 0);
    await visible(text(admin, "没有符合条件的记录"));
    await shot(width + "-empty");
    await field("actor").fill("9001");
    await select("result", "拒绝");
    assert.ok((await load(query)).items.every(r => r.actor === "9001" && r.time.startsWith(latest)));
    await load(reset);
    assert.equal(await field("start").inputValue(), "");
    await shot(width + "-list");

    step(width + " 详情键盘与焦点");
    const detail = button(admin, "查看第1条详情");
    await detail.press("Enter");
    await visible(dialog);
    await visible(text(dialog, "记录来源"));
    await shot(width + "-detail");
    await admin.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await visible(admin.locator('button[aria-label="查看第1条详情"]:focus'));

    step(width + " 分页切换");
    await admin.locator(".audit-pagination .ant-select-selector").click();
    await load(() => admin.locator(".ant-select-dropdown:visible .ant-select-item-option-content").filter({ hasText: /^10\s*条/ }).click());
    assert.equal(await rows.count(), 10);
    await load(() => admin.locator(".ant-pagination-item-2").click());
    await visible(admin.locator(".ant-pagination-item-2.ant-pagination-item-active"));
    await admin.locator(".audit-pagination").scrollIntoViewIfNeeded();
    await shot(width + "-page");
    await load(query);
    await visible(admin.locator(".ant-pagination-item-1.ant-pagination-item-active"));
    await admin.locator(".audit-pagination .ant-select-selector").click();
    await load(() => admin.locator(".ant-select-dropdown:visible .ant-select-item-option-content").filter({ hasText: /^20\s*条/ }).click());

    step(width + " 故障重试");
    await admin.route("**/api/admin/audit?*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await button(admin, "刷新").click();
    await visible(button(admin, "重试"));
    await shot(width + "-retry");
    await load(() => button(admin, "重试").press("Enter"));
    checks.push(width + " 导航、筛选、空态、分页、详情、Esc 还焦和错误重试");
  }

  step("请求倒序与首次空集合");
  let unlock;
  const gate = new Promise(resolve => { unlock = resolve; });
  await admin.route("**/api/admin/audit?*actor=9001*", async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  await field("actor").fill("9001");
  const held = admin.waitForResponse(r => r.url().includes("actor=9001"));
  await query();
  await visible(admin.locator(".audit-card .ant-spin-spinning"));
  await field("actor").fill("x".repeat(64));
  const empty = await load(query);
  assert.equal(empty.total, 0);
  unlock();
  await (await held).finished();
  await admin.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await visible(text(admin, "没有符合条件的记录"));
  // 业务：初始化和登录本身必有记录，仅对无筛选空库的展示复用真实空集合响应。
  await admin.route("**/api/admin/audit?*", route => route.fulfill({ json: empty }), { times: 1 });
  await load(reset);
  await visible(text(admin, "暂无审计记录"));
  await load(() => button(admin, "刷新").click());
  checks.push("加载态、延迟响应未覆盖新结果，空集合显示及真实刷新恢复");
  step("同名工号与匿名事件隔离");
  await menu(admin, "用户管理").click();
  const initial = secret();
  await add("anonymous", initial);
  await confirm(admin, "新增员工");
  const named = await device();
  await login(named, "anonymous", secret(), false);
  await login(named, "anonymous", initial);
  await load(() => menu(admin, "审计日志").click());
  await field("actor").fill("anonymous");
  const selected = await load(query);
  assert.equal(selected.total, 1);
  assert.deepEqual([selected.items[0].action, selected.items[0].result], ["login", "success"]);
  await visible(rows.locator("td.audit-person").first().getByText("anonymous", { exact: true }));
  assert.equal(db.prepare("SELECT count(*) AS n FROM auth_audit WHERE actor='anonymous' AND result='success'").get().n, 1);
  await shot("identity");
  checks.push("同名员工登录显示真实工号，精确检索不混入匿名失败");
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(output, "restart.json"), JSON.stringify({ outages }), { flag: "wx" });
  fs.writeFileSync(path.join(output, "audit.json"), JSON.stringify(checks, null, 2), { flag: "wx" });
  db.close();
  console.log("PASS", checks.length, "audit browser checks");
};
