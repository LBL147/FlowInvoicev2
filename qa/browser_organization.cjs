// S16-05：每个身份使用独立浏览器上下文。口令和 CSRF 只在内存传递。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function verifyOrganization({
  admin, employee, base, directory, output, restart, step, password, errors, db, before, history,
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
  step("部门增改停、重复和检索");
  await tab("部门管理");
  await nameDept("临时组");
  await nameDept("临时组", null, "部门名称已存在");
  await shot(admin, "01-duplicate");
  await cancel();
  await nameDept("项目组", "临时组");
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
  await visible(text(admin, "管理组织、账号和会话"));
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
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  const rail = manifest.tickets[0];
  const source = fs.readFileSync(path.join(directory, "tickets", rail.file), "utf8");
  async function submit(suffix) {
    await menu(employee, "提交报销");
    const raw = source.replace(rail.invoice_no, "S16-" + suffix).replace("528.50", "2100.00");
    await employee.locator('input[type="file"]').setInputFiles({
      name: suffix + ".txt", mimeType: "text/plain", buffer: Buffer.from(raw),
    });
    await employee.getByText("直接报销（未做事前申请）").click();
    await employee.locator("#declared_amount").fill("2100");
    return response(employee, "/api/reimburse", () => employee.getByRole("button", { name: /提交报销，交给/ }).click());
  }
  step("员工提交并验证首审与未来责任");
  await login(employee, owner.id, owner.pw);
  const item = await submit("FIRST");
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
  await login(reviewer, review.id, review.pw);
  await menu(reviewer, "审批中心");
  await approve(reviewer, review, "leader_decision", "08-review");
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
  await employee.reload();
  const second = await submit("SECOND");
  assert.equal(second.employee_dept_snapshot, "销售部");
  assert.deepEqual(second.approval_chain.map(n => n.id), ["2001", "4001"]);
  assert.deepEqual(history().filter(r => r.request_id !== second.request_id), [...before, old]);
  step("原会话即时撤权");
  await role(owner, "撤销普通员工");
  assert.equal(await direct(employee, "/api/reimburse", {}), 403);
  await employee.getByText(/当前账号暂无可用业务权限/).waitFor({ timeout: 12000 });
  checks.push("部门改名与调岗后新单使用新链，已付历史逐字不变，原会话撤权后接口 403、无需刷新菜单自动更新");
  const audit = await (await admin.request.get(base + "/api/admin/audit?size=100")).json();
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
  }, null, 2));
  console.log("PASS", checks.length, "organization browser checks");
};
