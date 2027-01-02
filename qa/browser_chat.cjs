// S16-11：只连接本轮回环服务。同一浏览器换账号，独立管理员上下文模拟即时撤权。
const assert = require("node:assert/strict");

module.exports = async function chat({
  page, browser, base, adminPassword, manifest, login, logout, employee, menu, restart,
  checkStatus, shot, passed, get, stage,
}) {
  const history = "/api/assistant/conversations";
  const turns = page.locator(".fc-turn");
  const field = page.getByLabel("财务问题");
  const enter = () => checkStatus(history, 200, () => menu("财务助手").click());
  const choose = async (label, value) => {
    stage("选择" + label);
    await page.locator(".fc .ant-select").filter({ has: page.getByRole("combobox", { name: label }) })
      .locator(".ant-select-selector").click();
    await page.locator(".ant-select-dropdown:visible .ant-select-item-option").filter({ hasText: value }).first().click();
  };
  async function ask(question, expected) {
    stage("财务提问 " + question);
    await field.fill(question);
    const response = await checkStatus("/api/assistant/finance", 200, () => field.press("Enter"));
    const body = await response.json();
    assert.equal(body.mode, "rules");
    await turns.last().filter({ hasText: question }).filter({ hasText: expected }).filter({ hasText: "规则回答" }).waitFor();
    return body;
  }
  const path = body => history + "/" + body.chat_id;
  stage("本人付款月");
  await enter();
  const own = await ask("本月已付多少", "260.00 元");
  assert.equal(own.month, manifest.baseline.month);
  await ask("那上月呢", "0.00 元");
  await ask("差多少", "+260.00 元");
  await shot("04-mine");
  passed("1001 本月 260、上月 0、差额 +260，离线规则标识");

  stage("范围与单据");
  await choose("查询范围", "指定单据");
  assert.equal(await turns.count(), 0);
  const rid = manifest.history_request_id;
  await choose("报销单号", rid);
  const single = await ask("入审金额怎么算？", "260.00");
  assert.notEqual(single.chat_id, own.chat_id);
  await ask("目前审批到哪一步？", "已记录模拟付款");
  await ask("帮我批准并付款", "只读");
  await shot("05-read-only");
  await choose("查询范围", "我的报销");
  await choose("查询范围", "指定单据");
  assert.equal(await turns.count(), 0);
  assert.equal(await page.locator(".fc").getByText(rid, { exact: true }).count(), 0);
  await choose("历史会话", "入审金额");
  await turns.nth(2).filter({ hasText: rid }).waitFor();
  assert.equal((await ask("怎么算？", "已记录模拟付款")).chat_id, single.chat_id);
  passed("换范围清除单号，重开指定单恢复上下文，拒绝代审批与付款");

  stage("新对话与清空");
  await page.getByRole("button", { name: "新对话" }).click();
  assert.equal(await turns.count(), 0);
  await choose("历史会话", "入审金额");
  await page.getByRole("button", { name: "清空当前对话" }).click();
  await checkStatus(path(single), 204, () => page.locator(".ant-popconfirm .ant-btn-primary").click());
  await turns.first().waitFor({ state: "hidden" });
  assert.equal((await get(path(single))).status(), 404);
  assert.equal((await get(history)).status(), 200);
  passed("新对话保留历史，清空仅删除所选对话");

  stage("重启恢复与断网");
  await restart(true);
  await page.reload();
  assert.equal((await (await enter()).json()).length, 1);
  await choose("历史会话", "本月已付");
  await turns.nth(2).filter({ hasText: "+260.00" }).waitFor();
  await page.getByRole("switch", { name: "DeepSeek 分析", checked: true }).waitFor();
  const fallback = await ask("差多少", "+260.00");
  assert.equal(fallback.fallback_reason, "网络不可用");
  await turns.last().getByText(/已自动切回规则/).waitFor();
  await shot("06-offline");
  passed("重启恢复三轮，模拟断网后差额一致且明确降级");
  // 业务：断网请求已占最后一个名额，再问时只能查规则，绝不能重发。
  const limited = await ask("差多少", "+260.00");
  assert.equal(limited.fallback_reason, "今日模型额度已用尽");
  await turns.last().getByText(/已自动切回规则 · 今日模型额度已用尽/).waitFor();
  await shot("06-quota");
  passed("日额度耗尽后规则追问仍返回 +260.00，提示额度已用尽");

  stage("同浏览器切换账号");
  await logout();
  await login("1002", employee, true, true);
  assert.deepEqual(await (await enter()).json(), []);
  assert.equal((await get(path(own))).status(), 404);
  assert.equal(await turns.count(), 0);
  await ask("本月已付多少", "2000.00");
  await ask("那上月呢", "260.00");
  await ask("差多少", "+1740.00");
  await page.setViewportSize({ width: 390, height: 844 });
  await field.scrollIntoViewIfNeeded();
  await shot("07-mobile");
  await page.setViewportSize({ width: 1366, height: 768 });
  passed("1002 看不到 1001 历史，跨账号直读 404，本人差额 +1740，窄屏无横溢");

  stage("临时授予汇总与财务明细");
  const admin = await browser.newContext();
  const response = await admin.request.post(base + "/api/auth/login", {
    data: { username: "9001", password: adminPassword },
  });
  assert.equal(response.status(), 200);
  const headers = { "X-CSRF-Token": (await response.json()).csrf_token };
  async function role(grant) {
    const result = await admin.request.put(base + "/api/admin/users/1002/roles", {
      headers, data: { role: "cashier", grant },
    });
    assert.equal(result.status(), 204);
  }
  await role(true);
  await menu("财务看板").waitFor();
  await enter();
  const company = await ask("本月已付多少", "2260.00");
  await ask("那上月呢", "260.00");
  const diff = await ask("差多少", "+2000.00");
  assert.deepEqual(diff.facts.map(item => item.value), ["260.00 元", "2260.00 元", "+2000.00 元"]);
  await shot("08-company");
  await choose("查询范围", "指定单据");
  await choose("报销单号", manifest.dashboard_samples.cross_month.request_id);
  const ownRequest = await ask("入审金额", "2000.00");
  await choose("报销单号", rid);
  assert.equal(await turns.count(), 0);
  const finance = await ask("入审金额", "260.00");
  assert.notEqual(ownRequest.chat_id, finance.chat_id);
  assert.ok(!(await turns.innerText()).includes("2000.00"));
  passed("同一范围从本人 2000 元原单换到他人 260 元已付单，单号和金额不串单");
  passed("1002 临时财务权限，公司已付 2260、上月 260、差额 +2000，可查已付原单");

  stage("原登录撤权");
  await role(false);
  assert.equal((await get(path(company))).status(), 403);
  assert.equal((await get(path(finance))).status(), 404);
  const remaining = await (await get(history)).json();
  assert.deepEqual(remaining.map(item => item.scope), ["request", "mine"]);
  assert.equal(remaining[0].chat_id, ownRequest.chat_id);
  await menu("财务看板").waitFor({ state: "hidden" });
  await enter();
  await choose("历史会话", "本月已付");
  await turns.nth(2).filter({ hasText: "+1740.00" }).waitFor();
  assert.ok(!(await page.locator(".fc").innerText()).includes(rid));
  await shot("09-revoked");
  await admin.close();
  passed("撤权后旧公司对话 403、失权原单 404，目录仅余本人汇总及本人原单");
};
