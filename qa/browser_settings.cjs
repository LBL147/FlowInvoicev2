// S16-13：仅在本次离线新批次中变更制度，不保存口令、会话或原始响应。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

module.exports = async function settings({
  page, context, base, directory, manifest, results, login, logout, employee, button, menu, adminPassword,
  checkStatus, shot, passed, get, stage, submit, restart,
}) {
  const url = "/api/admin/settings";
  const original = "travel-demo-v1";
  const read = async endpoint => (await get(endpoint)).json();
  const dialog = page.getByRole("dialog");
  const entry = page.locator(".settings .ant-card").first();
  const examples = entry.locator(".rule-examples");
  const old = manifest.tickets[0];
  const source = fs.readFileSync(path.join(directory, "tickets", old.file), "utf8");
  results.cases = [];

  async function upload(amount, version, chain, hotel = false) {
    stage("提交 " + version + " " + amount);
    await menu("提交报销").click();
    const invoice = source.replace(old.invoice_no, "RULE-" + results.cases.length).replace("528.50", amount);
    await page.locator('input[type="file"]').setInputFiles(hotel ? path.join(directory, "tickets", manifest.tickets[2].file)
      : { name: "test.txt", mimeType: "text/plain", buffer: Buffer.from(invoice) });
    await page.getByText("直接报销（未做事前申请）").click();
    await page.locator("#declared_amount").fill(amount);
    const result = await (await checkStatus("/api/reimburse", 200, submit)).json();
    assert.equal(result.policy_version, version);
    assert.equal(result.total_amount, +amount);
    assert.deepEqual(result.approval_chain.map(n => n.id), chain);
    await page.locator(".risk-evidence").getByText(version, { exact: true }).waitFor();
    results.cases.push({ amount, version, chain });
    if (hotel) {
      const rule = result.risk_report.items.find(item => item.rule_id === "T01");
      assert.deepEqual([rule.limit, rule.difference], ["420.25", "29.75"]);
      await page.locator(".risk-evidence").getByText(/提交时制度依据/).scrollIntoViewIfNeeded();
      await shot("08-hotel");
    }
    await menu("工作台").click();
    await button("全部报销").waitFor();
    passed(version + " 实单 " + amount + " 元 · " + chain.join(" → "));
    return "/api/requests/" + result.request_id;
  }

  async function manage() {
    await logout();
    stage("管理员进入系统设置");
    await page.getByPlaceholder("请输入工号").fill("9001");
    await page.getByPlaceholder("请输入密码").fill(adminPassword);
    await checkStatus("/api/auth/login", 200, () => page.getByPlaceholder("请输入密码").press("Enter"));
    await menu("系统设置").press("Enter");
    await examples.waitFor();
  }

  assert.equal(await menu("系统设置").count(), 0);
  assert.equal((await get(url)).status(), 403);
  passed("普通员工不可见且直访被拒");
  const small = ["2001"], large = ["2001", "4001"];
  const pending = await upload("1550.01", original, small);
  await manage();
  const initial = await read(url);
  assert.deepEqual(Object.keys(initial).sort(), ["draft", "history", "model_configured", "model_usage"]);
  assert.deepEqual(initial.model_usage, { calls: 0, limit: 100, tokens: 0, unknown_calls: 0 });
  await page.getByText(/今日调用 0 \/ 100 次/).waitFor();
  assert.equal(initial.model_configured, false);
  assert.equal(initial.history[0].version, original);
  assert.deepEqual(initial.history[0].examples.map(x => Number(x.amount)), [1999.99, 2000, 2000.01]);
  await shot("04-yaml");
  passed("初始 YAML 与模型状态白名单");
  // 只替换本页一次汇总响应，验证未知用量不显示为零，不写入演示库。
  await page.route("**" + url, route => route.fulfill({ json: { ...initial,
    model_usage: { calls: 1, limit: 100, tokens: null, unknown_calls: 1 } } }), { times: 1 });
  await checkStatus(url, 200, () => button("刷新设置").click());
  await page.getByText(/今日调用 1 \/ 100 次，其中 1 次用量未知/).waitFor();
  assert.equal(await page.getByText(/已报告 0 个 token/).count(), 0);
  await checkStatus(url, 200, () => button("刷新设置").click());
  await page.getByText(/今日调用 0 \/ 100 次/).waitFor();
  passed("未报告用量显示未知，刷新后恢复实际汇总");
  stage("无效时限与草稿");
  await button("新建草稿").press("Enter");
  for (const [key, value] of Object.entries({ approval_threshold: "1550.01", hotel_daily_limit: "420.25",
    approval_sla_hours: "2", approval_escalate_hours: "1", basis: "差旅补充规定第十三条" })) {
    await dialog.locator("#" + key).fill(value);
  }
  await checkStatus(url + "/draft", 409, () => button("保存并预览").click());
  await dialog.getByRole("alert").filter({ hasText: "升级须晚于催办" }).waitFor();
  assert.deepEqual(await read(url), initial);
  await shot("05-invalid");
  passed("无效时限不生效，保留表单");
  await dialog.locator("#approval_escalate_hours").fill("4");
  await checkStatus(url + "/draft", 204, () => button("保存并预览").click());
  await button("发布草稿").waitFor();
  await restart();
  await checkStatus(url, 200, () => page.reload());
  await button("发布草稿").waitFor();
  const saved = await read(url);
  assert.deepEqual(saved.history, initial.history);
  assert.deepEqual(saved.draft.examples.map(x => Number(x.amount)), [1550, 1550.01, 1550.02]);
  await shot("06-draft");
  passed("重启保留草稿和原生效版，预览阈值前后一分");
  stage("发布制度");
  await button("发布草稿").click();
  await button("确认发布").waitFor();
  await shot("07-publish");
  await checkStatus(url + "/publish", 204, () => button("确认发布").click());
  await entry.getByText("travel-v2").waitFor();
  await logout();
  await login("1001", employee, true, true);
  assert.equal((await read(pending)).policy_version, original);
  await upload("1550.00", "travel-v2", small);
  const equal = await upload("1550.01", "travel-v2", large);
  await upload("1550.02", "travel-v2", large);
  const hotel = await upload("450.00", "travel-v2", small, true);
  passed("新住宿上限 420.25 元，超额 29.75 元");
  await logout();
  await login("2001", ["审批中心"]);
  const approval = await context.request.post(base + hotel + "/decide", {
    headers: { "X-CSRF-Token": (await read("/api/auth/me")).csrf_token },
    data: { action: "approve", comment: "核对住宿超限后特批" },
  });
  assert.equal((await approval.json()).status, "approved");
  await manage();
  stage("回退原版本");
  await page.locator(".ant-collapse-header").filter({ hasText: original }).click();
  await button("回退到 " + original).click();
  await checkStatus(url + "/restore", 204, () => button("确认回退").click());
  await entry.getByText("travel-v3").waitFor();
  await restart();
  await page.reload();
  await entry.getByText("travel-v3").waitFor();
  await shot("09-history");
  const restored = await read(url);
  assert.equal(restored.history.length, 3);
  assert.equal(restored.history[0].restored_from, original);
  assert.deepEqual(restored.history[0].values, initial.history[0].values);
  for (const [action, target] of [["draft", original], ["publish", "travel-v2"], ["restore", "travel-v3"]]) {
    const log = await read("/api/admin/audit?action=policy." + action);
    assert.equal(log.total, 1);
    assert.deepEqual([log.items[0].actor, log.items[0].target], ["9001", target]);
  }
  passed("回退生成新版本，重启后保留三版和三条审计");
  stage("窄屏与失败重试");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**" + url, route => route.fulfill({ status: 503, json: { detail: "设置暂不可用" } }), { times: 1 });
  await checkStatus(url, 503, () => button("刷新设置").click());
  await checkStatus(url, 200, () => button(/重\s*试/).press("Enter"));
  await entry.getByText("travel-v3").waitFor();
  await shot("10-mobile");
  await button("新建草稿").click();
  await page.locator(".ant-modal:focus-within").waitFor();
  assert.ok((await dialog.locator("#approval_threshold").boundingBox()).width > 180);
  await shot("11-editor");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  passed("390×844 无横向溢出，503 键盘重试与 Esc 关闭");
  await page.setViewportSize(results.viewport);
  await logout();
  await login("1001", employee, true, true);
  const before = await read(equal);
  assert.equal(before.policy_version, "travel-v2");
  assert.deepEqual(before.approval_chain.map(n => n.id), large);
  assert.equal(before.risk_report.policy.approval_sla_hours, 2);
  const approved = await read(hotel);
  assert.equal(approved.status, "approved");
  assert.equal(approved.policy_version, "travel-v2");
  assert.equal(approved.risk_report.policy.hotel_daily_limit, 420.25);
  assert.equal(approved.approval_records[0].actor, "2001");
  passed("回退后已批准单保留原版、住宿上限和审批实绩");
  await upload("1550.01", "travel-v3", small);
  passed("回退后在途单仍保留原审批链与时限");
  for (const name of ["flowinvoice.db", "checkpoints.sqlite"]) {
    const db = new DatabaseSync(path.join(directory, name), { readOnly: true });
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    db.close();
  }
  passed("业务库与检查点完整性和外键通过");
};
