// S16-10 复用 OCR 浏览器会话，验证同一单的原件、实绩、财务投影和导出。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = function jointChecks({ base, button, menu, shot, sample, directory, mark }) {
  const reports = {};
  const replay = {};
  const samples = [];
  let original, rid, history;
  const api = base + "/api/dashboard/";
  const data = async r => { assert.equal(r.status(), 200); return r.json(); };

  async function denied(p, id, month) {
    const me = await data(await p.request.get(base + "/api/auth/me"));
    assert.equal(me.employee_id, id);
    const headers = { "X-CSRF-Token": me.csrf_token };
    for (const format of ["xlsx", "pdf"]) {
      const res = await p.request.post(api + "export", { headers, data: { month, format, metric: "paid" } });
      assert.equal(res.status(), 403);
      assert.ok(!res.headers()["content-disposition"]);
    }
    assert.equal((await p.request.get(api + "details?metric=paid&month=" + month)).status(), 403);
  }

  async function capture(p) {
    // Chromium 调试协议的 postData 可能省略附件。保留原生副本，仅在当前页面内重放一次。
    return p.evaluateHandle(() => {
      const send = window.fetch;
      let copy;
      window.fetch = (url, options) => {
        if (url !== "/api/reimburse") return send(url, options);
        window.fetch = send;
        const request = new Request(url, options);
        copy = request.clone();
        return send(request);
      };
      return async () => (await send(copy)).json();
    });
  }

  async function submitted(p, main, resend) {
    mark("逐票归属与重复提交");
    rid = main.request_id;
    original = base + "/api/requests/" + rid + "/originals/" + encodeURIComponent(main.tickets[0].invoice_input.object_key);
    assert.deepEqual(main.tickets.map(t => t.file_name).sort(),
      ["clear.png", "hotel.xml", "layer.pdf", "scan.pdf", "train.ofd"]);
    assert.deepEqual(main.rejected.map(t => t.file_name).sort(), ["bad-date.txt", "same.xml"]);
    for (const t of main.tickets) samples.push({ file: t.file_name, amount: t.invoice_data.amount, result: "accepted" });
    for (const t of main.rejected) samples.push({ file: t.file_name, result: t.category });
    // 作用：原样重发 multipart，核对拒重与 UI 防双击两个不同层次。
    const duplicate = await resend.evaluate(send => send());
    await resend.dispose();
    assert.equal(duplicate.status, "returned");
    assert.ok(!duplicate.payment && !duplicate.tickets?.length && !duplicate.total_amount);
    assert.equal(duplicate.rejected.filter(t => t.category === "duplicate_invoice").length, 6);
    assert.deepEqual(duplicate.rejected.filter(t => t.category === "ocr_failed").map(t => t.file_name), ["bad-date.txt"]);
    assert.equal(duplicate.rejected.length, 7);
    replay.submit = duplicate.status;
    await denied(p, "1001", main.tickets[0].invoice_data.date.slice(0, 7));
    const wrong = original.replace(rid, duplicate.request_id);
    assert.notEqual(wrong, original);
    assert.equal((await p.request.get(wrong)).status(), 404);
    const me = await data(await p.request.get(base + "/api/auth/me"));
    const attempt = await p.request.post(base + "/api/requests/" + rid + "/pay",
      { data: {}, headers: { "X-CSRF-Token": me.csrf_token } });
    assert.equal(attempt.status(), 403);
  }

  async function decision(p, id, result, request) {
    // 业务：处理人可读本单原件。重复终审返回原结果，不能再次占用预算。
    const res = await p.request.get(original);
    assert.equal(res.status(), 200);
    assert.equal(res.headers()["cache-control"], "no-store");
    assert.ok((await res.body()).equals(fs.readFileSync(sample("clear.png"))));
    const again = await p.request.fetch(request);
    replay[id] = again.status();
    assert.equal(again.status(), id === "2001" ? 403 : 200);
    if (id === "4001") {
      assert.deepEqual((await again.json()).approval_records, result.approval_records);
      await p.keyboard.press("Escape");
      await p.getByRole("dialog").waitFor({ state: "hidden" });
      const summary = await view(p, "leader");
      assert.deepEqual(summary.drilldown_metrics, []);
      await denied(p, id, summary.month);
    }
  }

  async function save(p, name, report) {
    for (const [format, label] of [["xlsx", "Excel"], ["pdf", "PDF"]]) {
      const [file, res] = await Promise.all([p.waitForEvent("download"),
        p.waitForResponse(r => r.url() === api + "export"),
        button(p, (report.metric ? "明细 " : "汇总 ") + label).click()]);
      assert.equal(res.status(), 200);
      assert.equal(res.headers()["cache-control"], "no-store");
      assert.ok(file.suggestedFilename().endsWith("." + format));
      await file.saveAs(path.join(directory, name + "." + format));
    }
    reports[name] = report;
  }

  async function view(p, stage) {
    mark(stage + " 看板与下载");
    const paid = stage === "paid";
    const next = name => p.waitForResponse(r => r.url().startsWith(api + name)).then(data);
    const [summary, detail] = await Promise.all([next("overview"),
      stage === "leader" ? null : next("details"), menu(p, "财务看板")]);
    if (stage === "loading") {
      assert.equal(summary.metrics.paid, "260.00");
      await save(p, "loading-summary", summary);
      return;
    }
    assert.equal(summary.metrics.in_review, "0.00");
    assert.equal(summary.metrics.approved, paid ? "0.00" : "2978.50");
    assert.equal(summary.metrics.paid, paid ? "3238.50" : "260.00");
    await p.locator(".dashboard-metric strong").filter({ hasText: paid ? "3,238.50" : "2,978.50" }).waitFor();
    await save(p, stage + "-summary", summary);
    if (!detail) return summary;
    assert.equal(detail.metric, "paid");
    if (!paid) {
      assert.equal(detail.total, 1);
      history = detail.items[0].request_id;
      assert.equal(detail.items[0].amount, "260.00");
    }
    const [pending] = await Promise.all([next("details"), button(p, "查看待付款明细").click()]);
    assert.deepEqual(pending.items.map(r => r.request_id), paid ? [] : [rid]);
    assert.equal(pending.total_amount, summary.metrics.approved);
    assert.equal(detail.total_amount, summary.metrics.paid);
    assert.deepEqual(detail.items.map(r => r.request_id), paid ? [rid, history] : [history]);
    if (paid) {
      const amounts = Object.fromEntries(summary.categories.map(r => [r.invoice_type, r.amount]));
      assert.deepEqual(amounts, { "打车行程单": "260.00", "火车票": "1057.00", "机票": "1021.50", "酒店发票": "900.00" });
      await Promise.all([next("details"), button(p, "查看已付款明细").click()]);
    }
    const current = paid ? detail : pending;
    const item = current.items[0];
    assert.deepEqual([item.request_id, item.dept, item.expense_group, item.amount, item.status],
      [rid, "销售部", "travel", "2978.50", paid ? "paid" : "approved"]);
    await p.locator(".dashboard-details .ant-table-row").filter({ hasText: rid }).filter({ hasText: "2,978.50" }).waitFor();
    await save(p, stage + "-details", current);
    await shot(p, stage);
    // 业务：出纳可追到原单，不能借财务权限下载原件或得到存储键。
    const source = await data(await p.request.get(base + "/api/requests/" + rid));
    assert.equal(source.status, item.status);
    assert.ok(!/object_key|file_path/.test(JSON.stringify(source)));
    assert.equal((await p.request.get(original)).status(), 404);
    const other = await data(await p.request.get(api + "details", { params: {
      metric: current.metric, dept: "研发部", expense_group: "travel", month: current.month } }));
    assert.equal(other.total, 0);
    assert.equal(other.total_amount, "0.00");
  }

  async function payment(p, request) {
    replay.payment = (await p.request.fetch(request)).status();
    assert.equal(replay.payment, 403);
    await p.keyboard.press("Escape");
    await p.getByRole("dialog").waitFor({ state: "hidden" });
    await view(p, "paid");
  }
  return { capture, submitted, decision, view, payment, denied, reports, replay, samples };
};
