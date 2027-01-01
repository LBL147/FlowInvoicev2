// S16-05：每个身份使用独立浏览器上下文。口令和 CSRF 只在内存传递。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function verifyOrganization({
  admin, employee, base, directory, output, restart, step, password, errors, outages, db, before, history, delivery, upgrade,
  button, field, modal, visible, row, text, device, login, choose, setPassword, confirm, secret,
}) {
  const checks = [];
  const [review, leader, finance, owner] = ["专组复核", "专组终审", "专组财务", "专组员工"]
    .map(name => ({ name, id: secret().slice(0, 9), pw: secret() }));
  const dialog = modal(admin);
  const tab = name => menu(admin, name);
  const menu = (page, name) => page.getByRole("menuitem", { name, exact: true }).click();
  const cancel = () => button(dialog, "取消").click();
  const shot = async (page, file) => {
    await page.locator(".ant-message-notice").first().waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, file + ".png"), fullPage: true,
      mask: [page.locator("input[type=password], .identity, .user-target, .ant-select-selection-item"),
        ...[review, leader, finance, owner].map(u => page.getByText(u.id, { exact: false }))], maskColor: "#cad5de" });
  };
  async function response(page, suffix, action) {
    const [r] = await Promise.all([page.waitForResponse(r => r.url().endsWith(suffix)), action()]);
    assert.equal(r.status(), 200);
    return r.json();
  }
  async function selectEmployee(id) {
    const filters = admin.locator(".users-filters");
    await field(filters, "employee_id").fill(id);
    await button(filters, "查询").click();
    await visible(row(id));
  }
  async function create(person, dept = "研发部", manager = "吴九 · 2003") {
    await button(admin, "新增员工").click();
    await field(dialog, "employee_id").fill(person.id);
    await field(dialog, "name").fill(person.name);
    await choose(admin, dialog, "dept", dept);
    await choose(admin, dialog, "manager", manager);
    await setPassword(admin, person.pw);
    await confirm(admin, "新增员工");
    await selectEmployee(person.id);
  }
  async function role(person, label, rejection) {
    await button(row(person.id), "角色").click();
    await choose(admin, dialog, "role-code", label);
    await confirm(admin, label.slice(0, 2), rejection);
  }
  async function transfer(person, dept, manager) {
    await button(row(person.id), "编辑").click();
    await choose(admin, dialog, "dept", dept);
    if (manager) await choose(admin, dialog, "manager", manager);
    await confirm(admin, "保存");
    await visible(text(row(person.id), dept));
  }
  async function assign(label, person, rejection) {
    const title = label === "终审人" ? "指派终审人" : "指派付款人";
    await button(row(label), "更换人员").click();
    await choose(admin, dialog, "value", person);
    await confirm(admin, title, rejection);
  }
  async function nameDept(name, previous, rejection) {
    if (previous) await button(row(previous), "改名").click();
    else await button(admin, "新建部门").click();
    await field(dialog, "value").fill(name);
    await confirm(admin, previous ? "部门改名" : "新建部门", rejection);
    if (!rejection) await visible(row(name));
  }
  async function direct(page, suffix, data) {
    const csrf = (await (await page.request.get(base + "/api/auth/me")).json()).csrf_token;
    return (await page.request.post(base + suffix, { headers: { "X-CSRF-Token": csrf }, data })).status();
  }
  if (upgrade) {
    // 业务：旧口令未知。升级比对完成后由管理员显式重置本次需要登录的三位历史人员。
    step("旧库升级后通过管理页面重置测试账号");
    for (const id of ["2001", "3001", "4001"]) {
      await selectEmployee(id);
      await button(row(id), "重置密码").click();
      await setPassword(admin, password);
      await confirm(admin, "重置密码");
    }
  }
  step("部门增改停、重复和检索");
  await tab("部门管理");
  const original = delivery ? "部门名称显示及横向滚动测试".repeat(4) : "临时组";
  await nameDept(original);
  await nameDept(original, null, "部门名称已存在");
  await shot(admin, "01-duplicate");
  await cancel();
  if (delivery) {
    await admin.setViewportSize({ width: 390, height: 844 });
    await visible(button(admin, "打开菜单"));
    await shot(admin, "01-long");
    await admin.setViewportSize({ width: 1366, height: 768 });
  }
  await nameDept("项目组", original);
  await nameDept("空组");
  await button(row("空组"), "停用").click();
  await confirm(admin, "停用部门");
  await visible(text(row("空组"), "已停用"));
  await admin.getByPlaceholder("按部门名称检索").fill("项目");
  assert.equal(await admin.locator("tbody tr[data-row-key]").count(), 1);
  await admin.setViewportSize({ width: 390, height: 844 });
  await visible(button(admin, "打开菜单"));
  await shot(admin, "02-mobile");
  await admin.setViewportSize({ width: 1366, height: 768 });
  await tab("角色与权限");
  await visible(text(admin, "管理组织、账号、会话和制度"));
  await shot(admin, "03-matrix");
  checks.push("部门增改停、重复拒绝、检索、窄屏与权限矩阵");
  await tab("用户管理");
  for (const [person, title] of [[review, "复核人"], [leader, "终审人"], [finance, "财务出纳"]]) {
    step("开户并授权 " + title);
    await create(person);
    await role(person, "授予" + title);
    await role(person, "撤销普通员工");
    if (person === review) await transfer(person, "项目组");
  }
  step("新员工开户及同部门上级");
  await create(owner, "项目组", review.name + " · " + review.id);
  await tab("审批指派");
  await assign("终审人", [leader.name, leader.id, "研发部"].join(" · "));
  await assign("财务付款人", [finance.name, finance.id, "研发部"].join(" · "));
  await visible(row(finance.id));
  await shot(admin, "04-assigned");
  await restart();
  await admin.reload();
  await tab("审批指派");
  await visible(row(leader.id));
  await visible(row(finance.id));
  await tab("部门管理");
  await visible(text(row("空组"), "已停用"));
  await button(row("项目组"), "停用").click();
  await confirm(admin, "停用部门", "部门仍有关联员工，请先调岗后再停用");
  await cancel();
  checks.push("独立开户、授权和撤权、调岗、直属上级、终审、付款指派及重启持久化，关联员工阻止停用");
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, upgrade ? "delivery.json" : "manifest.json"), "utf8"));
  const rail = manifest.tickets[0];
  const source = fs.readFileSync(path.join(directory, upgrade ? "delivery" : "tickets", rail.file), "utf8");
  let application;
  async function submit(suffix, resubmit = false) {
    if (!resubmit) await menu(employee, "提交报销");
    const raw = source.replace(rail.invoice_no, rail.invoice_no + "-" + suffix)
      .replace("张三", owner.name).replace("528.50", "2100.00");
    await employee.locator('input[type="file"]').setInputFiles({
      name: suffix + ".txt", mimeType: "text/plain", buffer: Buffer.from(raw),
    });
    if (application && suffix === "FIRST") {
      await employee.locator(".ant-select-selector").click();
      await employee.locator(".ant-select-item-option").filter({ hasText: application.app_id }).click();
    } else await employee.getByText("直接报销（未做事前申请）").click();
    await employee.locator("#declared_amount").fill("2100");
    const name = resubmit ? "确认重提并生成新单" : /提交报销，交给/;
    return response(employee, "/api/reimburse", () => employee.getByRole("button", { name }).click());
  }
  step("员工提交并验证首审与未来责任");
  await login(employee, owner.id, owner.pw);
  if (delivery) {
    await menu(employee, "事前申请");
    for (const id of ["start_date", "end_date"]) {
      const date = employee.locator("#" + id);
      await date.fill(manifest.date);
      await date.press("Enter");
    }
    await employee.locator("#purpose").fill("交付验收出差");
    application = await response(employee, "/api/advance", () => button(employee, "创建申请").click());
    assert.equal(application.employee_id, owner.id);
    await visible(text(employee, application.app_id));
  }
  const item = await submit("FIRST");
  if (delivery) assert.equal(item.advance_application.app_id, application.app_id);
  assert.deepEqual(item.approval_chain.map(n => n.id), [review.id, leader.id]);
  assert.equal(item.employee_dept_snapshot, "项目组");
  const rid = item.request_id, url = "/api/requests/" + rid;
  await visible(employee.locator(".request-detail"));
  await shot(employee, "05-submitted");
  await tab("审批指派");
  await assign("终审人", "孙七 · 4001 · 总经办", "该员工仍有在途审批责任，请在审批办结后再变更");
  await shot(admin, "06-inflight");
  await cancel();
  step("跨部门待办隔离及接口拒绝");
  const other = await device();
  await login(other, "2001", password);
  await menu(other, "审批中心");
  await visible(text(other, "暂无待办"));
  assert.equal((await other.request.get(base + url)).status(), 404);
  assert.equal(await direct(other, url + "/decide", { action: "approve" }), 404);
  await shot(other, "07-other");
  const final = await device();
  await login(final, leader.id, leader.pw);
  await menu(final, "审批中心");
  await visible(text(final, "暂无待办"));
  checks.push("新员工提交、首审快照、未来终审变更拦截、他部门页面无待办及读写均 404、终审未提前可见");
  async function approve(page, actor, next, title) {
    const current = page.getByRole("row").filter({ hasText: rid });
    await button(current, "查看并处理").click();
    await modal(page).locator("textarea").fill("已核对，同意本次报销");
    await shot(page, title);
    const result = await response(page, url + "/decide", () => page.getByRole("button", { name: /批\s*准/ }).click());
    assert.deepEqual([result.current_step, result.decision.actor], [next, actor.id]);
  }
  step("实际指派复核和终审");
  const reviewer = await device();
  let outsider;
  await login(reviewer, review.id, review.pw);
  await menu(reviewer, "审批中心");
  await approve(reviewer, review, "leader_decision", "08-review");
  if (delivery) {
    step("非指定终审和重复复核");
    outsider = await device();
    await login(outsider, "4001", password);
    await menu(outsider, "审批中心");
    await visible(text(outsider, "暂无待办"));
    const approval = { action: "approve", comment: "已核对，同意本次报销" };
    assert.equal(await direct(outsider, url + "/decide", approval), 404);
    assert.equal(await direct(reviewer, url + "/decide", approval), 403);
  }
  await final.reload();
  await menu(final, "审批中心");
  await approve(final, leader, "done", "09-leader");
  step("待付保护及非指派出纳拒绝");
  await assign("财务付款人", "赵六 · 3001 · 财务部", "仍有在审或待付款单据，请在付款办结后再变更财务人员");
  await cancel();
  const unassigned = await device();
  await login(unassigned, "3001", password);
  await menu(unassigned, "出纳端");
  await unassigned.getByRole("row").filter({ hasText: rid }).getByRole("button").click();
  await visible(modal(unassigned).locator(".request-detail"));
  assert.equal(await button(unassigned, "确认模拟打款").count(), 0);
  assert.equal(await direct(unassigned, url + "/pay", {}), 403);
  await shot(unassigned, "10-unassigned");
  step("财务付款和员工查看");
  const cashier = await device();
  await login(cashier, finance.id, finance.pw);
  await menu(cashier, "出纳端");
  await cashier.getByRole("row").filter({ hasText: rid }).getByRole("button").click();
  const paid = await response(cashier, url + "/pay", () => button(cashier, "确认模拟打款").click());
  assert.deepEqual([paid.status, paid.payment.actor], ["paid", finance.id]);
  await menu(employee, "我的报销");
  const mine = employee.getByRole("row").filter({ hasText: rid });
  await visible(text(mine, "已打款"));
  if (delivery) {
    step("复核付款、消息与申请占用");
    assert.equal(await direct(cashier, url + "/pay", {}), 403);
    const detail = await (await employee.request.get(base + url)).json();
    assert.equal(detail.messages.filter(m => m.to_role.includes(owner.id) && m.content.includes("模拟付款")).length, 1);
    const ledger = await (await employee.request.get(base + "/api/advances")).json();
    assert.deepEqual(ledger.map(a => [a.app_id, a.reserved_amount, a.remaining_amount]), [[application.app_id, 2100, -100]]);
    await mine.getByRole("button").click();
    await employee.getByText(/通知 \/ 邮件留痕/).click();
    await visible(modal(employee).getByText(/\[通知\].*模拟付款/).first());
    await employee.keyboard.press("Escape");
    await modal(employee).waitFor({ state: "hidden" });
    checks.push("本人创建申请，非指定终审与重复复核和付款被拒，付款通知与预算一致");
  }
  await shot(employee, "11-paid");
  checks.push("指定复核、终审批准，待付岗位变更拒绝，其他出纳无付款按钮且接口 403，指定出纳付款，员工看到已打款");
  step("人员调岗、岗位调整及新旧快照");
  const old = history().find(r => r.request_id === rid);
  await assign("终审人", "孙七 · 4001 · 总经办");
  await assign("财务付款人", "赵六 · 3001 · 财务部");
  await tab("部门管理");
  await nameDept("交付组", "项目组");
  await tab("用户管理");
  await selectEmployee(owner.id);
  await transfer(owner, "销售部", "李四 · 2001");
  if (delivery) {
    step("移交后撤销原复核权限，重启核对原单和审计");
    await selectEmployee(review.id);
    await role(review, "撤销复核人");
    assert.equal(await direct(reviewer, url + "/decide", { action: "approve" }), 403);
    await reviewer.getByText(/当前账号暂无可用业务权限/).waitFor({ timeout: 12000 });
    const records = () => db.prepare("SELECT actor, decision FROM approval_records WHERE request_id=? ORDER BY id")
      .all(rid).map(r => [r.actor, r.decision]);
    const expected = [[review.id, "approve"], [leader.id, "approve"], [finance.id, "pay"]];
    assert.deepEqual(records(), expected);
    const logs = async () => (await (await admin.request.get(base + "/api/admin/audit?size=100")).json()).items;
    const initial = await logs();
    assert.deepEqual(initial.filter(r => r.bill === rid).map(r => r.actor).sort(), expected.map(r => r[0]).sort());
    await restart();
    assert.deepEqual(await logs(), initial);
    assert.deepEqual(records(), expected);
    assert.deepEqual(db.prepare("SELECT amount FROM advance_reservations WHERE request_id=? AND app_id=?")
      .all(rid, application.app_id).map(r => r.amount), [2100]);
    assert.deepEqual(history(), [...before, old]);
    await admin.reload();
    await tab("审计日志");
    await visible(admin.locator(".ant-table-row").first());
    await shot(admin, "12-history");
    checks.push("移交撤权后再次重启，旧单、实绩、预算与审计顺序保持不变");
  }
  await employee.reload();
  const second = await submit("SECOND");
  assert.equal(second.employee_dept_snapshot, "销售部");
  assert.deepEqual(second.approval_chain.map(n => n.id), ["2001", "4001"]);
  assert.deepEqual(history().filter(r => r.request_id !== second.request_id), [...before, old]);
  if (delivery) {
    // 业务：调岗后的单据由新上级退回。同票重提产生新单，原单和作废单均不得记账。
    async function decide(page, id, action, comment) {
      await page.reload();
      await menu(page, "审批中心");
      await button(page.getByRole("row").filter({ hasText: id }), "查看并处理").click();
      await modal(page).locator("textarea").fill(comment);
      return response(page, "/api/requests/" + id + "/decide",
        () => modal(page).getByRole("button", { name: action }).click());
    }
    step("新上级退回，原票补正重提");
    const returned = await decide(other, second.request_id, /退\s*回/, "请补充出差说明");
    assert.equal(returned.status, "returned");
    await menu(employee, "我的报销");
    await button(employee.getByRole("row").filter({ hasText: second.request_id }), "查看详情").click();
    await button(employee, "补正重提").click();
    await visible(employee.getByText(/补正重提 · 原单号/));
    const corrected = await submit("SECOND", true);
    assert.equal(corrected.parent_request_id, second.request_id);
    assert.notEqual(corrected.request_id, second.request_id);
    step("补正后复核批准、终审作废与历史核对");
    const accepted = await decide(other, corrected.request_id, /批\s*准/, "补正完成");
    assert.equal(accepted.current_step, "leader_decision");
    const voided = await decide(outsider, corrected.request_id, /作\s*废/, "否决本次申请");
    assert.equal(voided.status, "voided");
    await shot(outsider, "13-void");
    assert.equal(db.prepare("SELECT count(*) AS n FROM advance_reservations WHERE request_id IN (?,?)")
      .get(second.request_id, corrected.request_id).n, 0);
    const branch = await (await admin.request.get(base + "/api/admin/audit?size=100")).json();
    for (const [id, expected] of [[second.request_id, ["return:2001"]], [corrected.request_id, ["approve.review:2001", "void:4001"]]]) {
      assert.deepEqual(branch.items.filter(r => r.bill === id).map(r => r.action + ":" + r.actor).sort(), expected);
    }
    assert.deepEqual(history().filter(r => ![second.request_id, corrected.request_id].includes(r.request_id)), [...before, old]);
    checks.push("新上级退回、原票补正重提、复核批准与终审作废，审计逐单核对且无付款及预算占用");
  }
  step("原会话即时撤权");
  if (delivery) {
    await tab("用户管理");
    await selectEmployee(owner.id);
  }
  await role(owner, "撤销普通员工");
  assert.equal(await direct(employee, "/api/reimburse", {}), 403);
  await employee.getByText(/当前账号暂无可用业务权限/).waitFor({ timeout: 12000 });
  checks.push("部门改名与调岗后新单使用新链，已付历史逐字不变，原会话撤权后接口 403、无需刷新菜单自动更新");
  const audit = await (await admin.request.get(base + "/api/admin/audit?size=100")).json();
  if (delivery) {
    const expected = { "department.create": 2, "department.rename": 2, "department.disable": 1,
      "user.create": 4, "user.edit": 2, "role.grant": 3, "role.revoke": 5, "assignment.change": 4 };
    if (upgrade) expected["user.reset"] = 3;
    const changes = db.prepare("SELECT action, actor FROM auth_audit WHERE result='success' AND action!='login'").all();
    assert.equal(changes.length, Object.values(expected).reduce((a, b) => a + b, 0));
    for (const [action, count] of Object.entries(expected)) {
      assert.equal(changes.filter(r => r.action === action && r.actor === "9001").length, count);
      assert.equal(audit.items.filter(r => r.action === action && r.result === "success" && r.actor === "9001").length, count);
    }
    assert.deepEqual(audit.items.filter(r => r.action === "admin.init").map(r => r.result).sort(), ["created", "unchanged"]);
    assert.ok(!/argon2|csrf|token_digest|cookie|api_key|original|state_json|password_hash|session_id/i.test(JSON.stringify(audit)));
    checks.push("重复初始化保留管理员、成功管理动作逐项计数、审计投影无敏感字段");
  }
  for (const [target, action, summary] of [[leader.id, "assignment.change", "总经理指派变更"],
    [finance.id, "assignment.change", "财务指派变更"], [owner.id, "user.edit", "部门 销售部，直属上级 2001"],
    ["项目组", "department.rename", "部门改名为交付组"]]) {
    assert.ok(audit.items.some(r => r.target === target && r.action === action && r.summary.includes(summary)));
  }
  checks.push("终审、财务指派及调岗、上级和部门改名审计");
  assert.deepEqual(errors, []);
  db.close();
  fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify({
    batch: manifest.batch, build: path.basename(process.argv[2]), checks, status: "passed",
    environment: upgrade ? "upgrade" : "new", historical: before.length, outages,
  }, null, 2));
  console.log("PASS", checks.length, "organization browser checks");
};
