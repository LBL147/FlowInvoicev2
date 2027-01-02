// 同一预写题集走真实抽屉。只记录核验后的事实、局部引用、模式、用量与时间。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const questions = require("./fixtures/assistant.json");

module.exports = async function verifyAssistant({
  page, directory, output, manifest, results, login, logout, employee, menu, button,
  checkStatus, shot, passed, get, submit, selectAdvance, stage, restart, online, boundary, browser, base, password,
}) {
  const endpoint = "/api/assistant/ask";
  const files = manifest.tickets.map(t => path.join(directory, "tickets", t.file));
  const drawer = page.locator(".assistant-drawer .ant-drawer-content");
  const entry = button("单据助手");
  const input = drawer.getByLabel("询问本单");
  const quick = { M1: "explain_amount", C1: "hotel", P0: "progress", P1: "progress", P2: "progress" };
  const cases = [...questions, ["P0", questions.find(x => x[0] === "P1")[1], ["直属上级复核", "2000.00"], ["timeline"]]];
  const open = async () => {
    if (!await drawer.isVisible()) await entry.click();
    await input.waitFor();
  };
  const close = async () => {
    if (await drawer.isVisible()) await drawer.locator(".ant-drawer-close").click();
    await drawer.waitFor({ state: "hidden" });
  };
  stage("四票与预算");
  await menu("提交报销").click();
  await page.locator('input[type="file"]').setInputFiles(files);
  await selectAdvance();
  assert.match(await page.locator(".ant-select-selection-item").innerText(), /¥1,800.00/);
  const main = await (await checkStatus("/api/reimburse", 200, submit)).json();
  const rid = main.request_id;
  assert.deepEqual([main.total_amount, main.tickets.length, main.rejected.length, main.risk_report.review_count],
    [2000, 3, 1, 2]);
  assert.deepEqual(main.tickets.map(t => t.invoice_data.invoice_type), ["火车票", "机票", "酒店发票"]);
  results.configuration = boundary ? "mock-boundary" : online ? "online" : "offline";
  results.questions = [];
  const url = "/api/requests/" + rid;
  const responseBox = drawer.locator(".assistant-response");
  const answer = drawer.locator(".assistant-answer");
  const safeShot = async name => {
    await page.waitForFunction(() => {
      const el = document.querySelector(".assistant-drawer .ant-drawer-content");
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return Math.abs(rect.right - innerWidth) < 1 && el.scrollWidth <= el.clientWidth;
    });
    await page.screenshot({ path: path.join(output, name + ".png"), animations: "disabled" });
  };

  async function ask(id, extra = "", blocked = false) {
    const [, question, expected, refs] = cases.find(q => q[0] === id);
    const name = extra + id;
    stage(name + " 提问");
    await open();
    const control = quick[id] ? drawer.locator('[data-intent="' + quick[id] + '"]') : drawer.getByRole("button", { name: /提\s*问/ });
    if (!quick[id]) await input.fill(question);
    else assert.equal(await control.textContent(), question);
    const start = Date.now();
    const response = await checkStatus(endpoint, id === "N3" ? 404 : 200, () => control.click());
    const ms = Date.now() - start;
    const body = await response.json();
    const row = { id: name, ms, expected, refs, diff: [], calls: 0, model: null, reason: null };
    if (id === "N3") {
      assert.deepEqual(body, { detail: "报销单不存在" });
      await drawer.getByText("单据不存在或当前账号无权查看").waitFor();
      assert.equal(await answer.count(), 0);
      assert.ok(!(await page.locator("body").innerText()).includes(rid));
      results.questions.push({ ...row, mode: "denied", status: 404 });
      await safeShot(name);
      return;
    }
    assert.ok(!JSON.stringify(body).includes(manifest.history_request_id));
    assert.ok(!/object_key|file_path|invoice_no|csrf|password|cookie|张三|1001|2001|4001/i.test(JSON.stringify(body).replaceAll(rid, "")));
    const actual = body.citations.map(c => c.ref.replace(rid, ""));
    const reason = body.fallback_reason ?? null;
    const usage = body.usage ?? {};
    const real = online && !blocked && !!usage.calls;
    Object.assign(row, { mode: body.mode, actual, facts: body.facts.map(f => [f.field, f.value]),
      calls: real ? usage.calls : 0, model: real ? usage.model : null, returned: real ? usage.returned_model : null,
      input: usage.prompt_tokens, output: usage.completion_tokens, tokens: usage.total_tokens, reason });
    row.diff = expected.filter(t => !body.answer.includes(t));
    console.log(name, body.mode, reason ?? "-", ms, "ms", usage.total_tokens ?? 0);
    assert.deepEqual(row.diff, []);
    assert.deepEqual(actual, refs);
    assert.equal(body.citations.length, refs.length);
    assert.ok(Number.isFinite(Date.parse(body.as_of)));
    const local = id.startsWith("N");
    assert.equal(body.mode, online && !blocked && !local ? "llm" : "rules");
    assert.equal(reason, local ? null : boundary ? "模型输出无效" : blocked ? "网络不可用" : null);
    if (boundary) {
      assert.ok(!JSON.stringify(body).includes("S17_PRIVATE_MARK"));
      assert.ok(!(await page.locator("body").innerText()).includes("S17_PRIVATE_MARK"));
      row.simulated_calls = usage.calls ?? 0;
    }
    assert.equal(usage.calls ?? 0, Number(!local && (online || blocked || boundary)));
    if (real) assert.ok(usage.total_tokens > 0 && usage.model === "deepseek-v4-flash");
    await answer.waitFor();
    assert.equal(await answer.textContent(), body.answer);
    assert.equal(await responseBox.locator("time").getAttribute("datetime"), body.as_of);
    assert.equal(await responseBox.locator(".ant-tag").innerText(), body.mode === "llm" ? "在线模型" : "规则回答");
    if (reason) await responseBox.getByText("已切换为规则回答 · " + reason).waitFor();
    assert.equal(await responseBox.locator("dd").count(), body.facts.length);
    assert.deepEqual(await responseBox.locator("dd").allTextContents(), body.facts.map(f => f.value));
    fs.writeFileSync(path.join(output, name + ".json"), JSON.stringify(row, null, 2) + "\n", { flag: "wx" });
    await safeShot(name);
    for (const [i, c] of body.citations.entries()) {
      stage(name + " 定位 " + i);
      await open();
      const link = drawer.locator("[data-ref]").nth(i);
      assert.equal(await link.getAttribute("data-ref"), c.ref);
      await link.click();
      await drawer.waitFor({ state: "hidden" });
      const selector = c.kind === "ticket" ? ".ticket-preview" : c.kind === "clause" ? "[data-clause]"
        : c.ref === "timeline" ? ".approval-timeline" : ".risk-evidence";
      await page.locator(selector + ":focus").waitFor();
      if (c.kind === "ticket") {
        const index = Number(actual[i].slice(1));
        await page.locator(".ticket-list button").nth(index - 1).filter({ hasText: "#" + index }).and(
          page.locator('[aria-pressed="true"]')).waitFor();
        if (index === 3) assert.match(await page.locator(selector).innerText(), /酒店发票/);
        if (index === 4) assert.match(await page.locator(selector).innerText(), /H01/);
      }
      if (c.kind === "clause") assert.equal(await page.locator(":focus").getAttribute("data-clause"), c.ref);
      if (!extra && ["C1", "M1", "P3"].includes(id)) await shot(name + "-link-" + i);
    }
    results.questions.push(row);
    return body;
  }

  async function advance(actor, action) {
    // 业务：独立登录推进审批，员工会话始终用原权限重查本单。
    stage("节点 " + actor);
    const ctx = await browser.newContext();
    const loginResponse = await ctx.request.post(base + "/api/auth/login", { data: { username: actor, password } });
    assert.equal(loginResponse.status(), 200);
    const change = await ctx.request.post(base + url + "/" + action, {
      headers: { "X-CSRF-Token": (await loginResponse.json()).csrf_token },
      data: action === "pay" ? {} : { action: "approve", comment: "已核实住宿与预算两项超额，同意特批" },
    });
    assert.equal(change.status(), 200);
    await ctx.close();
    await page.getByRole("row").filter({ hasText: rid }).getByRole("button").click();
    await page.locator(".ant-modal .detail-heading").filter({ hasText: rid }).waitFor();
  }

  for (const id of ["M1", "M2", "M3", "C2", "C3", "N1", "N2", "C1"]) await ask(id);
  await close();
  passed("金额、条款、无依据与未知，全部引用实际聚焦");
  for (const [width, height] of [[1920, 1080], [390, 844], [1366, 768]]) {
    await page.setViewportSize({ width, height });
    await open();
    for (const control of [input, drawer.locator("[data-intent=hotel]")]) await control.click({ trial: true });
    await safeShot(width + "x" + height);
    await close();
  }
  if (!online) {
    stage("失效引用");
    await open();
    // 作用：只替换本单引用，模拟旧界面与当前服务端证据不同步。
    await page.route("**" + endpoint, async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.citations[0].ref = rid + "#99";
      await route.fulfill({ response, json });
    }, { times: 1 });
    await drawer.locator("[data-intent=hotel]").click();
    await drawer.locator('[data-ref$="#99"]').click();
    await drawer.getByText("引用已失效，请刷新单据后再试").waitFor();
    await safeShot("stale-link");
    await close();
    passed("模拟失效引用，留在本单提示");
  }
  if (online) {
    stage("断开助手传输");
    await restart(true);
    for (const q of ["M1", "C1", "P0", "N1"]) await ask(q, "断网-", true);
    stage("恢复真实模型");
    await restart();
    await ask("M1", "恢复-");
  }
  await ask("P0", "补充-");
  if (!online) {
    stage("切单丢弃迟到回答");
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let fetched;
    const started = new Promise(resolve => { fetched = resolve; });
    await page.route("**" + endpoint, async route => {
      const response = await route.fetch();
      fetched();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await open();
    await drawer.locator("[data-intent=hotel]").click();
    await started;
    await close();
    await page.locator(".ticket-list button").first().click();
    await menu("我的报销").click();
    await page.getByRole("row").filter({ hasText: manifest.history_request_id }).getByRole("button").click();
    await open();
    await checkStatus(endpoint, 200, () => release());
    assert.equal(await answer.count(), 0);
    await close();
    await page.locator(".ant-modal-close").click();
    await page.locator(".ant-modal").waitFor({ state: "hidden" });
    passed("延迟回包时关闭抽屉切票、切单，旧答复不跨单展示");
  }
  await menu("我的报销").click();
  for (const [actor, action, id] of [["2001", "decide", "P1"], ["4001", "decide", "P2"], ["3001", "pay", "P3"]]) {
    await advance(actor, action);
    await ask(id);
    await page.locator(".ant-modal-close").click();
    await page.locator(".ant-modal").waitFor({ state: "hidden" });
  }
  const paid = await (await get(url)).json();
  const budget = (await (await get("/api/advances")).json()).find(a => a.app_id === manifest.app_id);
  assert.deepEqual([paid.status, paid.payment.actor, budget.remaining_amount], ["paid", "3001", -200]);
  passed("复核、终审、待付和已记录模拟付款，余额 -200");
  await logout();
  await login("1002", employee);
  stage("A02 本人直报和越权");
  assert.equal((await get(url)).status(), 404);
  const source = fs.readFileSync(files[0], "utf8").replace(manifest.tickets[0].invoice_no, manifest.batch + "-RD").replace("张三", "周八");
  await page.locator('input[type="file"]').setInputFiles({ name: "研发出差.txt", mimeType: "text/plain", buffer: Buffer.from(source) });
  await page.getByText("直接报销（未做事前申请）").click();
  await checkStatus("/api/reimburse", 200, submit);
  await open();
  assert.equal(await answer.count(), 0);
  // 作用：仅修改目标单号，保留周八真实的会话、令牌和页面错误处理。
  await page.route("**" + endpoint, route => route.continue({
    postData: JSON.stringify({ ...route.request().postDataJSON(), request_id: rid }),
  }), { times: 1 });
  await ask("N3");
  await close();
  await logout();
  passed("A02 周八越权助手 404，无旧回答");
  assert.equal(results.questions.filter(q => /^[MPCN][123]$/.test(q.id)).length, 12);
};
