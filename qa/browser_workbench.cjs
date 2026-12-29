// S08 浏览器业务验收。仅由 browser_session.cjs 在刚创建的独占批次调用。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

module.exports = async function workbench({
  page, context, directory, manifest, results, login, logout, employee, menu, text, button,
  checkStatus, shot, passed, get, submit, selectAdvance, stage, closeResult,
}) {
  const rail = manifest.tickets[0];
  const source = fs.readFileSync(path.join(directory, "tickets", rail.file), "utf8");
  const ticket = (name, amount = "528.50") => ({
    name: name + ".txt", mimeType: "text/plain",
    buffer: Buffer.from(source.replace(rail.invoice_no, name).replace("528.50", amount)),
  });
  const upload = (files) => page.locator('input[type="file"]').setInputFiles(files);
  const row = (id) => page.getByRole("row").filter({ hasText: id });
  const dialog = page.getByRole("dialog");
  const choice = page.locator(".ant-select-selection-item");
  const go = async (name) => {
    await button("进入" + name).click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
  };
  const send = async (action = submit) => {
    const res = await checkStatus("/api/reimburse", 200, action);
    const item = await res.json();
    await text(item.request_id).waitFor();
    return item;
  };
  async function create(day, purpose) {
    for (const id of ["start_date", "end_date"]) {
      const date = page.locator("#" + id);
      await date.fill(day);
      await date.press("Enter");
      assert.equal(await date.inputValue(), day);
    }
    await page.locator("#purpose").fill(purpose);
    const created = await (await checkStatus("/api/advance", 200, () => button("创建申请").click())).json();
    await text(created.app_id).waitFor();
    return created.app_id;
  }
  async function decide(id, approve) {
    await row(id).getByRole("button", { name: "查看并处理" }).click();
    await dialog.locator("textarea").fill(approve ? "" : "请补充出差说明再报销");
    const response = await checkStatus("/api/requests/" + id + "/decide", 200,
      () => button(approve ? /批\s*准/ : /退\s*回/).click());
    assert.equal((await response.json()).status, approve ? "approved" : "returned");
    const progress = dialog.locator(".approval-timeline");
    await progress.locator(approve ? '[data-decision="approve"]' : '[data-decision="return"]').waitFor();
    assert.ok(!(await progress.innerText()).includes("总经理"));
    await progress.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot(approve ? "single-approved" : "C02-timeline");
    await closeResult();
    await dialog.waitFor({ state: "hidden" });
  }
  const retry = button(/重\s*试/);
  const dbPath = path.join(directory, "flowinvoice.db");
  // 业务：对照活动票索引，不能只凭页面成功提示判定原票已释放。
  function active(number) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const ids = db.prepare("SELECT request_id FROM invoices WHERE invoice_no=? AND status='active'")
      .all(number).map((r) => r.request_id);
    db.close();
    return ids;
  }
  const sizes = [[1366, 768], [1920, 1080], [390, 844]];
  async function capture(view) {
    await page.locator(".ant-message-notice").first().waitFor({ state: "hidden" });
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await button(width < 992 ? "打开菜单" : "收起菜单").waitFor();
      if (view === "selection") await choice.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(width + "x" + height + "-" + view);
    }
    await page.setViewportSize({ width: 1366, height: 768 });
    await menu("工作台").waitFor();
  }

  stage("工作台重试与筛选");
  const failure = (route) => route.fulfill({ status: 503, json: { detail: "测试查询中断" } });
  await page.route("**/api/requests?employee_id=1001", failure);
  await page.reload();
  await text("测试查询中断").waitFor();
  assert.equal(await page.locator(".queue-actions").count(), 0);
  await shot("home-error");
  await page.unroute("**/api/requests?employee_id=1001", failure);
  await retry.click();
  await text(manifest.history_request_id).waitFor();
  await button(/已打款/).click();
  await row(manifest.history_request_id).waitFor();
  await choice.filter({ hasText: "已打款" }).waitFor();
  await page.getByPlaceholder("搜索报销单号").fill("NO-MATCH");
  await text("没有符合筛选条件的报销单").waitFor();
  await button("清除筛选").click();
  await row(manifest.history_request_id).waitFor();
  passed("工作台查询故障不报零，重试后已打款筛选、无结果与清除");

  stage("B07 直接报销");
  await page.route("**/api/advances?*", failure);
  await menu("提交报销").click();
  await text("测试查询中断").waitFor();
  await page.unroute("**/api/advances?*", failure);
  await retry.click();
  await selectAdvance();
  assert.equal(await page.locator("#declared_amount").inputValue(), "");
  await upload(ticket("S08-DIRECT"));
  await page.locator("#declared_amount").fill("530");
  await page.getByText("直接报销（未做事前申请）").click();
  await page.getByText(/申请预算不适用/).waitFor();
  await shot("B07-direct");
  // 作用：Chromium 不提供含文件的完整 multipart 请求体。只检查发送前的字段名，原请求原样送达后端。
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = function (url, init) {
      if (url === "/api/reimburse" && init?.body instanceof FormData) {
        window.submittedKeys = Array.from(init.body.keys());
        window.fetch = send;
      }
      return send.call(this, url, init);
    };
  });
  const directResponse = await checkStatus("/api/reimburse", 200, submit);
  const keys = await page.evaluate(() => window.submittedKeys);
  assert.ok(!keys.includes("app_id") && keys.includes("declared_amount"));
  const direct = await directResponse.json();
  assert.equal(direct.advance_application, null);
  assert.equal(direct.tickets[0].invoice_input.declared_amount, 530);
  assert.equal(direct.total_amount, 528.5);
  assert.ok(direct.risk_report.items.some((i) => i.rule_id === "BUD01" && i.action === "not_applicable"));
  await page.getByText(/直接报销，预算检查不适用/).first().waitFor();
  await shot("B07-direct-result");
  passed("申请加载重试，单票申报初始空，手填 530，切换直报未传申请，预算不适用");

  stage("B07 重叠申请");
  await menu("事前申请").click();
  const selected = await create(manifest.date, "临时客户拜访");
  await menu("提交报销").click();
  await page.getByText(/申请日期重叠/).waitFor();
  assert.equal(await choice.count(), 0);
  const original = ticket("S08-RESUBMIT");
  await upload(original);
  let posted = 0;
  page.on("request", (r) => { if (r.url().endsWith("/api/reimburse")) posted++; });
  await submit();
  await text("请明确选择一份出差申请").waitFor();
  assert.equal(posted, 0);
  await page.locator(".ant-select-selector").click();
  assert.equal(await page.locator(".ant-select-item-option").count(), 2);
  await page.locator(".ant-message-notice").first().waitFor({ state: "hidden" });
  await shot("B07-overlap");
  await page.locator(".ant-select-item-option").filter({ hasText: selected }).click();
  await page.locator(".ant-select-dropdown").waitFor({ state: "hidden" });
  const label = await choice.innerText();
  for (const word of [selected, "临时客户拜访", "申请预算", "已占用", "可用余额", "¥2,000.00", "¥0.00"]) {
    assert.ok(label.includes(word));
  }
  await capture("selection");
  const parent = await send();
  assert.equal(parent.advance_application.app_id, selected);
  assert.deepEqual(active("S08-RESUBMIT"), [parent.request_id]);
  passed("重叠时空选被拦，手选对应事由与 2,000 元预算，真实入审且占票");

  stage("1 至 10 张边界");
  await menu("工作台").click();
  await button("提交报销").click();
  await selectAdvance();
  await upload(Array.from({ length: 11 }, (_, i) => ticket("S08-MULTI-" + i, "12.00")));
  await page.getByText(/已选 11 张/).waitFor();
  assert.equal(await page.locator(".ant-upload-list-item").count(), 11);
  assert.ok(await button(/提交报销，交给/).isDisabled());
  await page.locator("#purpose").press("Enter");
  await page.getByText(/已选 11 张/).scrollIntoViewIfNeeded();
  await shot("limit-11");
  assert.equal(posted, 1);
  await page.locator(".ant-upload-list-item button").last().click();
  await text("发票文件（10/10 张）").waitFor();
  const ten = await send();
  assert.equal(ten.tickets.length, 10);
  assert.equal(ten.total_amount, 120);
  assert.equal(posted, 2);
  passed("11 张未截断，按钮和回车均未发送，移除一张后 10 张入审 120 元");
  results.B07 = { direct: direct.request_id, overlap: parent.request_id, selected, ten: ten.request_id };
  await logout();

  await login("2001", ["审批中心"], true, true);
  stage("C02 直属经理退回");
  await button(/进入审批中心（3）/).waitFor();
  await shot("home-2001");
  await go("审批中心");
  await decide(direct.request_id, true);
  await decide(parent.request_id, false);
  assert.deepEqual(active("S08-RESUBMIT"), []);
  await logout();
  passed("经理仅三项待办，直报批准、关联单退回，原票活动占用清零");

  await login("1001", employee, true, true);
  stage("C02 原因与重提");
  const ledger = await (await get("/api/advances")).json();
  assert.equal(ledger.length, 2);
  assert.ok(ledger.every((a) => a.reserved_amount === 0 && a.remaining_amount === a.estimated_amount));
  await capture("home");
  await button(/已退回/).click();
  await row(parent.request_id).waitFor();
  assert.equal(await page.locator(".ant-table-row").count(), 1);
  await button("查看详情").click();
  await dialog.getByText("请补充出差说明再报销", { exact: true }).first().waitFor();
  await button("补正重提").click({ trial: true });
  await shot("C02-returned");
  const [popup] = await Promise.all([
    context.waitForEvent("page"), dialog.getByRole("link", { name: /查看原件/ }).first().click(),
  ]);
  await popup.waitForLoadState();
  assert.ok((await (await context.request.get(popup.url())).body()).equals(original.buffer));
  await popup.close();
  await button("补正重提").click();
  await page.getByText("补正重提 · 原单号 " + parent.request_id).waitFor();
  await upload(original);
  await page.locator("#purpose").fill("临时客户拜访，已补充说明");
  await page.locator(".ant-select-selector").click();
  await page.locator(".ant-select-item-option").filter({ hasText: selected }).click();
  await shot("C02-resubmit");
  const child = await send(() => button("确认重提并生成新单").click());
  assert.equal(child.parent_request_id, parent.request_id);
  assert.notEqual(child.request_id, parent.request_id);
  assert.equal(child.status, "in_review");
  assert.equal(child.tickets[0].invoice_data.invoice_no, parent.tickets[0].invoice_data.invoice_no);
  assert.deepEqual(active("S08-RESUBMIT"), [child.request_id]);
  await text("原单号 " + parent.request_id).waitFor();
  await shot("C02-child");
  await button("查看报销记录").click();
  await row(child.request_id).waitFor();
  assert.equal(await page.locator(".ant-table-row").count(), 1);
  await button("查看详情").click();
  await button("查看原单 " + parent.request_id).click({ trial: true });
  await shot("C02-link");
  await button("查看原单 " + parent.request_id).click();
  await dialog.getByText(parent.request_id, { exact: true }).waitFor();
  await button("补正重提").waitFor();
  await page.locator(".ant-modal-close").click({ trial: true });
  await shot("C02-parent");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await button("清除筛选").click();
  for (const id of [parent.request_id, child.request_id]) await row(id).waitFor();
  await shot("C02-both");
  results.C02 = { parent: parent.request_id, child: child.request_id, invoice: "S08-RESUBMIT",
    active: [parent.request_id, null, child.request_id], reservedAfterDirectApproval: ledger.map((a) => a.reserved_amount) };
  passed("直报批准后两申请占用均零，退回筛选、原因与授权原件、同票新单入审、原单回查与两单并存");

  stage("失败任务同号重试");
  // 业务：仅本批创建失败快照。内存 broker 不启 worker，实际验证到重新入队。
  const failed = "S08-FAILED";
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO submissions(request_id,snapshot,status,error,attempts,created_at,updated_at) " +
    "VALUES (?,?,'failed',?,3,?,?)").run(failed,
      JSON.stringify([{ employee_id: "1001", mode: "direct", direction: "travel", file_path: path.join(directory, "tickets", rail.file) }]),
      JSON.stringify({ type: "Test", message: "模拟处理超时" }), manifest.date, manifest.date);
  db.close();
  await button(/刷\s*新/).click();
  await page.getByText(/失败原因：模拟处理超时/).waitFor();
  await page.getByText("已尝试 3 次").waitFor();
  await retry.scrollIntoViewIfNeeded();
  await shot("failed");
  const job = "/api/submissions/" + failed;
  const task = await (await checkStatus(job + "/retry", 200, () => retry.click())).json();
  assert.deepEqual([task.request_id, task.status], [failed, "pending"]);
  assert.equal((await (await get(job)).json()).status, "pending");
  await text("处理失败的任务").waitFor({ state: "hidden" });
  passed("失败任务显示尝试次数和原因，原 ID 真实重试转 pending");
  await logout();

  await login("1002", employee, true, true);
  stage("B07 无申请与补正");
  await text("还没有报销单").waitFor();
  await shot("home-1002");
  await button("全部报销").click();
  await text("还没有报销单").waitFor();
  await menu("提交报销").click();
  await page.getByText(/暂无有效出差申请/).waitFor();
  assert.ok(await button(/提交报销，交给/).isDisabled());
  await shot("B07-empty");
  await button("补办申请").click();
  const tomorrow = new Date(manifest.date + "T00:00:00Z");
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const future = await create(tomorrow.toISOString().slice(0, 10), "次日行程");
  await button("用此申请报销").click();
  await choice.filter({ hasText: future }).waitFor();
  const rd = ticket("S08-RD");
  rd.buffer = Buffer.from(rd.buffer.toString().replace("张三", "周八"));
  await upload(rd);
  const missing = await send();
  assert.equal(missing.status, "returned");
  assert.equal(missing.return_reason.category, "advance_missing");
  await text(missing.return_reason.message).waitFor();
  await shot("B07-missing");
  await button("查看报销记录").click();
  await button("查看详情").click();
  await button("补正重提").click();
  await upload(rd);
  await page.getByText("直接报销（未做事前申请）").click();
  const corrected = await send(() => button("确认重提并生成新单").click());
  assert.equal(corrected.parent_request_id, missing.request_id);
  assert.equal(corrected.status, "in_review");
  assert.equal(corrected.advance_application, null);
  assert.equal(corrected.approval_chain[0].id, "2003");
  results.B07.missing = missing.request_id;
  results.B07.corrected = corrected.request_id;
  await shot("B07-corrected");
  passed("无申请禁止关联提交，补办次日申请不覆盖今日票，真实退回后同票直报补正");
  await logout();

  for (const [id, queue, count, expected] of [
    ["2003", "审批中心", 1, corrected.request_id], ["4001", "审批中心", 0, null], ["3001", "出纳端", 1, direct.request_id],
  ]) {
    await login(id, [queue], true, true);
    stage("工作台队列 " + id);
    await button("进入" + queue + "（" + count + "）").waitFor();
    if (expected) await text(expected).waitFor();
    else await text("暂无待办").waitFor();
    await shot("home-" + id);
    await go(queue);
    if (expected) await row(expected).waitFor();
    else await text("暂无待办").waitFor();
    assert.equal(await page.locator(".ant-table-row:visible").count(), count);
    await logout();
    passed(id + " 队列逐单匹配 " + count + " 项");
  }
};
