// S16-08 / 10 Windows Chromium + 本机独立 WSL 服务。仅输出合成业务结果和批次。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
const { chromium } = require("playwright");

const [distro, folder, run] = process.argv.slice(2);
if (run) assert.match(run, /^fi(10|14)-[a-z0-9]{8,16}$/);
const loadTest = run?.startsWith("fi14-");
const root = run ? "/tmp/" + run : "/srv/flow";
assert.match(distro, /^fi08-[a-f0-9]{8}$/);
assert.equal(process.env.PYTHON_DOTENV_DISABLED, "1");
const batch = "s16-ocr-" + randomBytes(6).toString("hex");
const password = randomBytes(24).toString("hex");
const adminPassword = randomBytes(24).toString("hex");
const output = path.resolve(run ? "output/playwright/s16-10" : "output/playwright/s16-08", batch);
fs.mkdirSync(output, { recursive: true });
const port = "18609", base = "http://127.0.0.1:" + port;
const expected = JSON.parse(fs.readFileSync(path.join(folder, "expected.json")));
const sample = name => path.resolve(folder, name);
const checks = [], errors = [];
let service, browser, stage = "启动", stderr = "";
let revoking = false;
const mark = text => { stage = text; console.log(stage); };
const button = (p, name) => p.getByRole("button", { name });
const row = (p, id) => p.getByRole("row").filter({ hasText: id });
const submit = p => button(p, /提交报销，交给/);
const directory = path.resolve(".flowinvoice/batches", batch);
if (run) fs.mkdirSync(directory);
const joint = run && require("./browser_joint.cjs")({ base, button, menu, shot, sample, directory, mark });

async function stop() {
  if (!service || service.exitCode !== null) return;
  const closed = once(service, "close");
  service.stdin.end("\n");
  await closed;
}
async function start(action) {
  await stop();
  service = spawn("wsl.exe", ["-d", distro, "--cd", root, "--exec", "unshare",
    "--mount", "--ipc", "--uts", "--pid", "--fork", "--mount-proc",
    "setpriv", "--reuid=10001", "--regid=10001", "--clear-groups", "--no-new-privs",
    "env", "-i", "PATH=/opt/ocr/bin:/usr/bin:/bin", "HOME=/home/flow", "TZ=Asia/Shanghai",
    "LANG=C.UTF-8", "PYTHONPATH=" + root + "/scripts/offline:" + root + "/vendor", "PYTHON_DOTENV_DISABLED=1",
    "PYTHONDONTWRITEBYTECODE=1", "OPENBLAS_NUM_THREADS=1", "HF_HUB_OFFLINE=1",
    "FLOWINVOICE_REDIS_DSN=memory://", "PADDLE_PDX_MODEL_SOURCE=bos", "FLOWINVOICE_OCR_OFFLINE=1",
    ...(action === "missing" ? ["PADDLE_PDX_CACHE_HOME=/srv/flow/results/" + batch] : []),
    "python", "-m", "qa.ocr_service", batch, port, action === "seed" ? action : "restart",
    ...(joint ? ["--joint"] : []), ...(loadTest ? ["--load"] : [])],
    { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  service.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-5000); });
  if (action === "seed") service.stdin.write(password + "\n" + adminPassword + "\n");
  for (let i = 0; i < 150 && service.exitCode === null; i++) {
    if (await fetch(base + (joint ? "/healthz" : "/openapi.json")).then(r => r.ok).catch(() => false)) return;
    await wait(400);
  }
  throw Error("service");
}
async function response(p, url, run) {
  const [r] = await Promise.all([p.waitForResponse(r => r.url() === base + url, { timeout: 180000 }), run()]);
  assert.equal(r.status(), 200);
  const result = await r.json();
  if (joint && url.endsWith("/decide")) await joint.decision(p, result.decision.actor, result, r.request());
  if (joint && url.endsWith("/pay")) await joint.payment(p, r.request());
  return result;
}
async function login(id, narrow = false) {
  const context = await browser.newContext({ locale: "zh-CN", reducedMotion: "reduce",
    viewport: narrow ? { width: 390, height: 844 } : { width: 1366, height: 768 } });
  await context.route("**/*", route => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    errors.push("external");
    return route.abort();
  });
  const p = await context.newPage();
  p.setDefaultTimeout(15000);
  p.on("pageerror", e => errors.push(e.name));
  p.on("console", m => { if (m.type() === "error" && !/status of (401|422)/.test(m.text())) errors.push("console"); });
  p.on("response", r => {
    const url = new URL(r.url()).pathname;
    // 业务：撤销 1001 后，个人列表或消息轮询可能比 me 先收到 401，仍须验证退出及原件失权。
    if (revoking && id === "1001" && r.status() === 401 && r.request().method() === "GET"
      && ["/api/requests", "/api/messages"].includes(url)) return;
    if (r.status() >= 400 && !(url === "/api/auth/me" && r.status() === 401)
      && !(url.endsWith("/recognize") && r.status() === 422)) errors.push(String(r.status()) + url.split("/")[2]);
  });
  await p.goto(base);
  await p.getByPlaceholder("请输入工号").fill(id);
  const field = p.getByPlaceholder("请输入密码");
  await field.fill(id === "9001" ? adminPassword : password);
  await field.press("Enter");
  await p.locator("header").filter({ hasText: id }).waitFor();
  return p;
}
async function menu(p, name) {
  if (p.viewportSize().width === 390) await button(p, "打开菜单").click();
  await p.getByRole("menuitem", { name, exact: true }).click();
  await p.locator(".nav-drawer").waitFor({ state: "hidden" });
}
async function shot(p, name) {
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.equal(await p.getByPlaceholder("请输入密码").count(), 0);
  await p.screenshot({ path: path.join(output, name + ".png"), animations: "disabled" });
}
async function decide(id, rid, action, comment) {
  const p = await login(id);
  await menu(p, "审批中心");
  await button(row(p, rid), "查看并处理").click();
  await p.locator(".ant-modal textarea").fill(comment);
  const result = await response(p, "/api/requests/" + rid + "/decide", () => button(p.locator(".ant-modal"), action).click());
  assert.equal(result.decision.actor, id);
  await p.context().close();
  return result;
}

async function main() {
  console.log(batch);
  const probe = require("node:net").createServer();
  await new Promise((ok, fail) => probe.once("error", fail).listen(Number(port), "127.0.0.1", ok));
  probe.close();
  await start("seed");
  browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--no-proxy-server"] });
  mark("创建申请");
  const p = await login("1001");
  await menu(p, "事前申请");
  for (const id of ["start_date", "end_date"]) {
    await p.locator("#" + id).fill(expected[0].truth.date);
    await p.locator("#" + id).press("Enter");
    assert.equal(await p.locator("#" + id).inputValue(), expected[0].truth.date);
  }
  await p.locator("#purpose").fill("合成票据出差");
  const app = await response(p, "/api/advance", () => button(p, "创建申请").click());
  assert.equal(app.estimated_amount, 2000);
  const record = p.locator(".advance-record").filter({ hasText: app.app_id });
  await button(record, "用此申请报销").click();
  mark("多票识别与移除重传");
  const upload = names => p.locator('input[type="file"]').setInputFiles(names.map(sample));
  const card = name => p.locator(".ocr-review").filter({ hasText: name });
  const finance = loadTest && await login("3001");
  await upload(["missing.png", "clear.png", "broken.pdf", "scan.pdf", "hotel.xml", "same.xml", "bad-date.txt"]);
  await p.getByText(/正在识别票据/).first().waitFor();
  assert.ok(await submit(p).isDisabled());
  await shot(p, "01-loading");
  // 业务：员工预检期间用另一会话实际下载两种报表，服务端按同一时钟判定重叠。
  if (finance) {
    await joint.view(finance, "loading");
    await finance.context().close();
  }
  await card("missing.png").filter({ hasText: "发票号码" }).waitFor({ timeout: 150000 });
  await card("broken.pdf").filter({ hasText: "文件损坏" }).waitFor();
  await card("missing.png").scrollIntoViewIfNeeded();
  await shot(p, "02-rejected");
  for (const name of ["missing.png", "broken.pdf"]) {
    await p.locator(".ant-upload-list-item").filter({ hasText: name }).locator("button").click();
    await card(name).waitFor({ state: "hidden" });
  }
  await upload(joint ? ["layer.pdf", "train.ofd"] : ["layer.pdf"]);
  for (const name of ["clear.png", "scan.pdf", "layer.pdf"]) {
    const truth = expected.find(t => t.file === name).truth;
    await card(name).filter({ hasText: truth.invoice_no }).waitFor({ timeout: 150000 });
    for (const v of Object.values(truth)) assert.ok((await card(name).innerText()).includes(v));
    if (name !== "layer.pdf") {
      assert.ok(await submit(p).isDisabled());
      const box = card(name).getByRole("checkbox");
      await box.focus();
      await p.keyboard.press("Space");
      assert.ok(await box.isChecked());
    }
  }
  await card("clear.png").scrollIntoViewIfNeeded();
  await shot(p, "03-checked");
  mark("原件重识别与同批查重");
  let writes = 0;
  const resend = joint && await joint.capture(p);
  p.on("request", r => { if (r.url() === base + "/api/reimburse") writes++; });
  const main = await response(p, "/api/reimburse", () => submit(p).dblclick());
  const rid = main.request_id, url = "/api/requests/" + rid;
  assert.equal(writes, 1);
  if (joint) {
    await joint.submitted(p, main, resend);
    assert.equal(writes, 2);
  }
  assert.equal(main.advance_application.app_id, app.app_id);
  assert.deepEqual(main.rejected.map(t => t.category).sort(), ["duplicate_invoice", "ocr_failed"]);
  const total = joint ? 2978.50 : 2450;
  assert.equal(main.total_amount, total);
  assert.equal(main.current_step, "review");
  for (const t of main.tickets) {
    const truth = expected.find(e => e.file === t.file_name).truth;
    for (const [key, v] of Object.entries(truth)) assert.equal(t.invoice_data[key], key === "amount" ? +v : v);
    await button(p.locator(".ticket-list"), t.file_name).click();
    await p.locator(".ticket-preview:focus").filter({ hasText: truth.invoice_no }).waitFor();
  }
  assert.deepEqual(main.tickets.slice(0, 2).map(t => t.method), ["ocr", "ocr"]);
  await shot(p, "04-details");
  checks.push(`混合 ${main.tickets.length + 2} 张，${main.tickets.length} 张入审 ${total} 元，重复和日期错误未入审，双击仅一次写入`);
  mark("复核、终审和模拟付款");
  assert.equal((await decide("2001", rid, /批\s*准/, "核对原件，确认超限")).current_step, "leader_decision");
  assert.equal((await decide("4001", rid, /批\s*准/, "同意本次超额")).status, "approved");
  const cashier = await login("3001");
  if (joint) await joint.view(cashier, "approved");
  await menu(cashier, "出纳端");
  await row(cashier, rid).getByRole("button").click();
  const paid = await response(cashier, url + "/pay", () => button(cashier, "确认模拟打款").click());
  assert.equal(paid.payment.actor, "3001");
  await cashier.context().close();
  await menu(p, "事前申请");
  await record.filter({ hasText: joint ? "2,978.50" : "2,450.00" }).filter({ hasText: joint ? "978.50" : "450.00" }).waitFor();
  const ledger = (await (await p.request.get(base + "/api/advances")).json()).find(a => a.app_id === app.app_id);
  assert.deepEqual([ledger.reserved_amount, ledger.remaining_amount], [total, 2000 - total]);
  await shot(p, "05-budget");
  checks.push(`2001、4001、3001 各一条实绩，预算占用 ${total} 余额 ${2000 - total}`);
  mark("已付款原件访问和会话撤销");
  const original = base + url + "/originals/" + encodeURIComponent(main.tickets[0].invoice_input.object_key);
  assert.equal((await p.request.get(original)).status(), 200);
  await menu(p, "我的报销");
  await row(p, rid).getByRole("button").click();
  await button(p.locator(".ticket-list"), "clear.png").click();
  await p.locator(".ticket-preview a").waitFor();
  for (const id of ["1002", "9001"]) {
    const other = await login(id);
    assert.equal((await other.request.get(base + url)).status(), 404);
    assert.equal((await other.request.get(original)).status(), 404);
    if (joint) await joint.denied(other, id, expected[0].truth.date.slice(0, 7));
    if (id === "9001") {
      const csrf = (await (await other.request.get(base + "/api/auth/me")).json()).csrf_token;
      revoking = true;
      assert.equal((await other.request.post(base + "/api/admin/sessions/revoke",
        { headers: { "X-CSRF-Token": csrf }, data: { employee_id: "1001" } })).status(), 200);
    }
    await other.context().close();
  }
  await p.getByPlaceholder("请输入工号").waitFor();
  assert.equal(await p.locator(".ticket-preview, .original-actions").count(), 0);
  assert.equal((await p.request.get(original)).status(), 401);
  checks.push("他人及纯管理员详情和原件拒绝，撤销会话自动卸载详情，旧会话原件 401");
  await p.context().close();
  if (joint) {
    await stop();
    const match = stderr.match(/JOINT_OK (.+)/);
    if (!match || service.exitCode !== 0) {
      console.error("Linux", service.exitCode, stderr.match(/joint_checks\.py", line \d+|PROBES [^\r\n]+/g));
      throw Error("Linux checks");
    }
    const evidence = { batch, checks, errors, browser: browser.version(), ...JSON.parse(match[1]),
      samples: joint.samples, reports: joint.reports, replay: joint.replay };
    assert.deepEqual(errors, []);
    fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify(evidence, null, 2), { flag: "wx" });
    console.log("PASS", evidence.health);
    return;
  }
  mark("重启及窄屏查单");
  await start("restart");
  const m = await login("1001", true);
  await menu(m, "我的报销");
  await row(m, rid).filter({ hasText: "已打款" }).getByRole("button").click();
  await button(m.locator(".ticket-list"), "clear.png").click();
  await m.locator(".ticket-preview").filter({ hasText: "88012201" }).waitFor();
  await button(m.locator(".ticket-list"), "scan.pdf").click();
  await m.locator(".ticket-preview:focus").filter({ hasText: "88012204" }).waitFor();
  await shot(m, "06-mobile");
  await m.keyboard.press("Escape");
  await m.getByRole("dialog").waitFor({ state: "hidden" });
  await menu(m, "提交报销");
  // 作用：只延迟第一次真实预识别的返回，检查移除和同名重传后旧响应不会覆盖新票。
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  await m.route("**/api/reimburse/recognize", async route => {
    started();
    await gate;
    await route.continue();
  }, { times: 1 });
  await m.locator('input[type="file"]').setInputFiles(sample("layer.pdf"));
  await ready;
  await m.locator(".ant-upload-list-item button").click();
  await m.locator(".ocr-review").waitFor({ state: "hidden" });
  await m.locator('input[type="file"]').setInputFiles({ name: "layer.pdf", mimeType: "application/pdf",
    buffer: fs.readFileSync(sample("partial.pdf")) });
  await m.locator(".ocr-review").filter({ hasText: "价税合计" }).waitFor();
  const late = await response(m, "/api/reimburse/recognize", release);
  assert.equal(late.fields.invoice_no, "88012205");
  await m.locator(".ocr-review").filter({ hasText: "价税合计" }).waitFor();
  await m.locator(".ant-upload-list-item button").click();
  await m.locator(".ocr-review").waitFor({ state: "hidden" });
  checks.push("延迟旧响应，同名重传不串票");
  await m.locator('input[type="file"]').setInputFiles(sample("clear.png"));
  await m.getByRole("checkbox").waitFor({ timeout: 120000 });
  await m.getByRole("checkbox").scrollIntoViewIfNeeded();
  await shot(m, "07-mobile-check");
  await m.reload();
  await m.locator("header").waitFor();
  assert.equal(await m.locator(".ocr-review").count(), 0);
  checks.push("重启后历史已付、窄屏逐票及焦点、Esc、缓存识别、刷新清空待核对票");
  await m.context().close();
  mark("缺失模型与非 OCR 降级");
  await start("missing");
  const f = await login("1001", true);
  await menu(f, "提交报销");
  await f.locator('input[type="file"]').setInputFiles([sample("clear.png"), sample("layer.pdf")]);
  await f.getByText(/模型不可用/).waitFor({ timeout: 90000 });
  await f.locator(".ocr-review").filter({ hasText: "88012205" }).waitFor();
  await f.getByText(/模型不可用/).scrollIntoViewIfNeeded();
  await shot(f, "08-no-model");
  assert.ok(await submit(f).isDisabled());
  checks.push("空模型目录实际降级，文本 PDF 仍可识别");
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify({ batch, rid, checks, errors, browser: browser.version() }, null, 2));
  console.log("PASS", checks.length);
}
main().catch(e => {
  console.error(stage, e.name, e.stack.split("\n").filter(s => /browser_(ocr|joint).cjs/.test(s)).slice(-4),
    errors, stderr.match(/\w+Error:/g)?.slice(-3));
  process.exitCode = 1;
}).finally(async () => { await browser?.close(); await stop(); });
