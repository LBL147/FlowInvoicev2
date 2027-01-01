// S16-12：在本次随机批次中验证真实收件人、重启补扫和原单授权。
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

module.exports = async function messages({
  page, context, base, directory, manifest, results, login, logout, employee, button, menu,
  checkStatus, shot, passed, get, stage, submit, selectAdvance, restart, closeResult,
}) {
  const inbox = "/api/messages?page=1";
  const drawer = page.locator(".inbox");
  const bell = button(/^消息中心/);
  const entries = id => drawer.locator("article").filter({ hasText: id });
  const read = async url => (await get(url)).json();
  const post = async (url, data) => context.request.post(base + url, {
    headers: { "X-CSRF-Token": (await read("/api/auth/me")).csrf_token }, data,
  });
  async function open() {
    const response = await checkStatus(inbox, 200, () => bell.click());
    const data = await response.json();
    await drawer.getByText("消息中心 · " + data.unread + " 条未读").waitFor();
    assert.equal(await drawer.locator("article").count(), data.items.length);
    return data;
  }
  async function close() {
    await page.locator(".inbox:focus-within").waitFor();
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
  }
  async function upload(count) {
    await menu("提交报销").click();
    const files = manifest.tickets.slice(0, count).map(t => path.join(directory, "tickets", t.file));
    await page.locator('input[type="file"]').setInputFiles(files);
    await selectAdvance();
    await page.getByPlaceholder("如：上海客户拜访往返高铁").fill("出差报销");
    const body = await (await checkStatus("/api/reimburse", 200, submit)).json();
    assert.equal(body.current_step, "review");
    return body.request_id;
  }
  async function handle(id, action, comment) {
    const pay = action === "pay";
    await button(pay ? /查\s*看/ : "查看并处理").first().click();
    await page.locator(".ant-modal textarea").fill(comment);
    const ok = button(pay ? "确认模拟打款" : action === "return" ? /退\s*回/ : /批\s*准/);
    const url = "/api/requests/" + id + (pay ? "/pay" : "/decide");
    const result = await (await checkStatus(url, 200, () => ok.click())).json();
    await closeResult();
    return result;
  }

  stage("退回单提交");
  const returned = await upload(1);
  await logout();
  await login("2001", ["审批中心"]);
  stage("个人铃铛与单据跳转");
  const initial = await open();
  const first = initial.items.find(item => item.request_id === returned);
  assert.ok(first.can_open && !first.read_at && first.title.includes("待复核"));
  await shot("04-review");
  const mark = "/api/messages/" + first.message_id + "/read";
  await checkStatus(mark, 204, () => entries(returned).getByText("查看单据").click());
  await page.locator(".request-modal").getByText(returned, { exact: false }).first().waitFor();
  await shot("05-detail");
  await page.keyboard.press("Escape");
  await page.locator(".request-modal").waitFor({ state: "hidden" });
  await entries(returned).getByText("已读", { exact: true }).waitFor();
  assert.equal((await read(inbox)).unread, initial.unread - 1);
  // 业务：刷新失败显示服务端错误，重试后重新核对身份与计数。
  await page.route("**" + inbox, route => route.fulfill({ status: 503, json: { detail: "消息服务暂不可用" } }), { times: 1 });
  await checkStatus(inbox, 503, () => button("刷新消息").click());
  await drawer.getByText("消息服务暂不可用").waitFor();
  await shot("05-unavailable");
  await checkStatus(inbox, 200, () => drawer.getByRole("button", { name: /重\s*试/ }).click());
  await entries(returned).getByText("已读", { exact: true }).waitFor();
  passed("模拟 503 不显示空列表，重试恢复已读状态");
  await close();
  await restart();
  await page.reload();
  const again = await open();
  assert.equal(again.unread, initial.unread - 1);
  assert.equal(again.total, initial.total);
  await entries(returned).getByText("已读", { exact: true }).waitFor();
  await close();
  passed("2001 铃铛跳转原单，已读计数减一，服务重启刷新无重复");
  await logout();
  await login("2003", ["审批中心"]);
  stage("异部门拒绝");
  assert.equal((await open()).total, 0);
  assert.equal((await post(mark)).status(), 404);
  assert.equal((await get("/api/requests/" + returned)).status(), 404);
  await drawer.getByText("暂无个人消息").waitFor();
  await shot("06-isolated");
  await close();
  passed("2003 同角色不同部门，收件箱为空，跨人标读和原单均 404");
  await logout();
  await login("2001", ["审批中心"]);
  stage("退回");
  assert.equal((await handle(returned, "return", "请补充行程")).status, "returned");
  await logout();
  await login("1001", employee, true, true);
  stage("退回通知");
  await open();
  await entries(returned).getByText(/已退回/).waitFor();
  await shot("07-returned");
  await close();
  passed("1001 收到复核退回，原票释放");
  const id = await upload(3);
  results.request_id = id;
  const request = "/api/requests/" + id;
  await logout();
  stage("模拟挂起 73 小时");
  // 作用：只改本脚本新批次中指定待审单的时间，重启后由同步服务自身补扫。
  assert.match(path.basename(directory), /^\d{8}-s16-12-[0-9a-f]{10}$/);
  assert.equal(path.dirname(directory), path.resolve(".flowinvoice/batches"));
  const aged = spawnSync(process.env.S14_PYTHON || path.resolve(".venv/Scripts/python.exe"), ["-c", [
    "import sqlite3, sys, datetime",
    "start = datetime.datetime.now() - datetime.timedelta(hours=73)",
    "with sqlite3.connect(sys.argv[1]) as db:",
    "    sql = \"UPDATE requests SET state_json=json_set(state_json,'$.paused_at',?) WHERE request_id=? AND status='in_review' AND current_step='review'\"",
    "    assert db.execute(sql, (start.isoformat(), sys.argv[2])).rowcount == 1",
  ].join("\n"), path.join(directory, "flowinvoice.db"), id], { windowsHide: true });
  assert.equal(aged.status, 0);
  await restart();
  await login("4001", ["审批中心"]);
  stage("监督不授权");
  const supervision = (await open()).items.filter(m => m.request_id === id);
  assert.equal(supervision.length, 1);
  assert.ok(!supervision[0].can_open);
  await entries(id).getByText("仅供知会").waitFor();
  assert.equal((await post(request + "/decide", { action: "approve" })).status(), 404);
  assert.equal((await get(request)).status(), 404);
  await shot("08-supervision");
  await close();
  passed("同步启动补扫，4001 仅收监督知会，提前读单与审批均 404");
  await logout();
  await restart();
  await login("2001", ["审批中心"]);
  stage("重复扫描与窄屏");
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await open();
  const reminders = mobile.items.filter(m => m.request_id === id);
  assert.equal(reminders.length, 2);
  const reminder = entries(id).filter({ hasText: "复核超时" });
  await reminder.getByText("标为已读").click();
  await reminder.getByText("已读", { exact: true }).waitFor();
  const marked = await read(inbox);
  assert.equal(marked.unread, mobile.unread - 1);
  assert.ok(marked.items.find(m => m.request_id === id && m.title.includes("复核超时")).read_at);
  await drawer.getByText("消息中心 · " + marked.unread + " 条未读").waitFor();
  await shot("09-mobile");
  await close();
  await shot("10-bell");
  await page.setViewportSize(results.viewport);
  assert.deepEqual((await read(request)).allowed_actions, ["approve", "return"]);
  passed("再次补扫仅一条复核催办，窄屏标读，2001 审批权不变");
  assert.equal((await handle(id, "approve", "已核对")).current_step, "leader_decision");
  await logout();
  await login("4001", ["审批中心"]);
  stage("终审提醒");
  await open();
  await entries(id).getByText(/复核通过/).waitFor();
  await shot("11-leader");
  await close();
  assert.equal((await handle(id, "approve", "同意")).status, "approved");
  await logout();
  await login("3001", ["出纳端"]);
  stage("待付提醒");
  await open();
  await entries(id).getByText(/待付款/).waitFor();
  await shot("12-finance");
  await close();
  assert.equal((await handle(id, "pay", "模拟付款")).status, "paid");
  await logout();
  await login("1001", employee, true, true);
  stage("已付通知");
  await open();
  await entries(id).getByText(/已确认模拟付款/).waitFor();
  await shot("13-paid");
  assert.equal((await read(request)).status, "paid");
  passed("复核通过到 4001、终审通过到 3001、模拟付款到 1001");
};
