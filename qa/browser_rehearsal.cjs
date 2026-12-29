// S14 计时包括开场、真实页面操作、讲解停留及收尾。录屏只录浏览器画面。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { setTimeout: wait } = require("node:timers/promises");
const questions = require("./fixtures/assistant.json");

module.exports = function rehearsal(page, results, response) {
  const css = `<style>body{margin:64px;font:24px/1.65 "Microsoft YaHei";color:#123456}
    h1{margin:24px 0 44px;font-size:46px}img{width:690px;float:left;margin-right:40px}
    b{color:#006b64}table{border-collapse:collapse;width:100%;text-align:left}
    td,th{padding:14px;border-bottom:1px solid #b5c8cf}small{color:#486078}</style>`;
  let start;
  const elapsed = () => Math.round(performance.now() - start);
  results.questions = [];
  results.marks_ms = {};
  return {
    async open(shot) {
      const photo = fs.readFileSync("output/playwright/s01/paid.png").toString("base64");
      start = performance.now();
      results.start_utc = new Date().toISOString();
      await page.setContent(css + `<small>FlowInvoice　/　${results.frontend}　/　${results.batch}</small>
        <h1>原版单票已付款，四张票怎样逐笔核查？</h1>
        <img src="data:image/png;base64,${photo}"><b>本地原版 cf384ed</b>
        <p>528.50 元车票，一级审批。<br>顶栏切换模拟身份。</p>
        <b>二开版 a6bfb0e 加工作区修改</b>
        <p>四人分账号办理，逐票解释拒收。<br>两级批注后，由出纳模拟付款。<br>可从已付合计查回原单。</p>`);
      await shot("00-baseline");
    },
    async pause(name) {
      results.marks_ms[name] = elapsed();
      const seconds = /^(00-|13-)/.test(name) ? 10 : /^(ask-|06-tickets|06-clause|10-timeline|12-paid)/.test(name) ? 6
        : /refresh|login|queue|06-assistant|06-ticket-1/.test(name) ? 1 : 3;
      await wait(seconds * 1000);
    },
    async ask(intent, id, shot) {
      const control = page.locator("[data-intent=" + intent + "]");
      const question = await control.textContent();
      const [, , expected, refs] = questions.find(row => row[0] === id);
      const t = performance.now();
      const body = await response(() => control.click());
      assert.equal(body.mode, "rules");
      assert.equal(body.usage?.calls ?? 0, 0);
      for (const part of expected) assert.ok(body.answer.includes(part));
      const citations = body.citations.map(c => c.ref.replace(results.request_id, ""));
      assert.deepEqual(citations, refs);
      await page.locator(".assistant-answer").filter({ hasText: body.answer }).waitFor();
      await page.getByText("规则回答", { exact: true }).waitFor();
      results.questions.push({ question, answer: body.answer, mode: body.mode, citations,
        as_of: body.as_of, ms: Math.round(performance.now() - t), calls: body.usage?.calls ?? 0 });
      await shot("ask-" + id);
    },
    async finish(shot) {
      assert.equal(results.stages.length, 5);
      assert.equal(results.questions.length, 3);
      await page.goto("about:blank");
      await page.setContent(css + `<small>FlowInvoice　/　${results.batch}　/　${results.request_id}</small>
        <h1>两次批准，一次模拟付款，四个时点均相差 0 分</h1>
        <table><tr><th>S13 核心验收</th><th>通过</th><th>二开内容</th></tr>
        <tr><td>A　账号与授权</td><td>4 / 4</td><td>服务端会话与角色工作台</td></tr>
        <tr><td>B　逐票核查</td><td>7 / 7</td><td>重复票拒收、住宿与预算分开核算</td></tr>
        <tr><td>C　审批与支付</td><td>5 / 5</td><td>动态指派、必填批注及重复操作校验</td></tr>
        <tr><td>D　对账与问答</td><td>4 / 4</td><td>看板下钻、条款引用与旧单兼容</td></tr></table>
        <p>沿用 LDFei 的差旅图和检查点。此次使用本地规则回答，验真与付款均为模拟。<br>
        SQLite 单进程，未验证多进程部署。历史模型联调详见 S10。</p>`);
      await shot("13-summary");
      results.elapsed_ms = elapsed();
      results.end_utc = new Date().toISOString();
      console.log(results.request_id, results.elapsed_ms, "ms");
      assert.ok(results.elapsed_ms <= 360000);
    },
  };
};
