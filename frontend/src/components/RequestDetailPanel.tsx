// 单据详情面板 —— 审核端/报销端共用的"报销单全貌"展示
// 业务：把 Agent 审核总结 / 政策依据(RAG) / 合规检查 / 审批链 / 审批记录 / 留痕 结构化呈现
import {
  Alert,
  Card,
  Collapse,
  Descriptions,
  List,
  Steps,
  Table,
  Tag,
  Timeline,
} from "antd";
import type { RequestDetail, RiskItem, TicketEvidence } from "../api/types";
import { useRole } from "../context/RoleContext";
import { originalUrl } from "../api/client";
import { Money, remainingAmount } from "./Money";
import { StatusTag, StepText } from "./StatusTag";

const CHAIN_STEPS = ["提交报销", "审核人复核", "领导决策", "批准/打款"];

/** #93 原件查看链接：object_key 存在才渲染（不存在=老数据无对象存储副本，不展示） */
function OriginalLink({ detail, objectKey }: { detail: RequestDetail; objectKey?: string }) {
  const { can } = useRole();
  if (!objectKey || !can("originals.read")) return null;
  return (
    <a
      href={originalUrl(detail.request_id, objectKey)}
      target="_blank"
      rel="noreferrer"
      style={{ whiteSpace: "nowrap" }}
    >
      查看原件 ↗
    </a>
  );
}

/** 票池查重和模拟验真分列，早退时不臆测没有执行的检查。 */
function TicketSource({ ticket }: { ticket: TicketEvidence }) {
  if (!ticket.ticket_ref) return null;
  const verify = { passed: "通过", failed: "未通过", skipped: "未执行" };
  const pool = { unique: "未重复", duplicate: "已占用", skipped: "未执行" };
  const methods: Record<string, string> = { regex: "文本提取", xml: "XML", ocr: "图片识别", llm: "模型提取" };
  return (
    <div style={{ color: "var(--ant-color-text-secondary)", overflowWrap: "anywhere" }}>
      {ticket.method ? methods[ticket.method] ?? ticket.method : "未识别"}
      {ticket.mock_verification && " · 模拟验真" + verify[ticket.mock_verification]}
      {ticket.active_invoice_check && " · 活动票号" + pool[ticket.active_invoice_check]}
    </div>
  );
}

/** 只格式化后端结构化结果，两个维度的差额分别展示。 */
function RiskValues({ item, requestId }: { item: RiskItem; requestId: string }) {
  if (item.rule_id === "R01" && item.limit != null) return (
    <>
      相似报销 · 门槛 <Money value={Number(item.limit)} />
      {item.observed == null ? " · 仅展示有权查看的记录" : <>，同日累计 <Money value={Number(item.observed)} /></>}
      {item.matches?.map((match) => (
        <div key={match.request_id}>
          {match.request_id === requestId ? "本单" : "关联单 " + match.request_id}
          {" · "}<Money value={Number(match.amount)} />
          {match.tickets.map((ticket, index) => (
            <span key={ticket.ticket_ref ?? index}>
              {" · "}{ticket.ticket_ref ? "第 " + ticket.ticket_ref.split("#")[1] + " 张" : "旧票"}
              {match.tickets.length > 1 && <> <Money value={Number(ticket.amount)} /></>}
            </span>
          ))}
        </div>
      ))}
    </>
  );
  if (item.action === "not_applicable" || item.observed == null || item.limit == null) return null;
  if (item.rule_id === "T02") return <>高铁 {item.observed}，可报至 {item.limit}</>;
  if (item.rule_id === "R02") return (
    <>申报 <Money value={Number(item.observed)} />，票面 <Money value={Number(item.face_amount)} />
      ，差额 <Money value={Number(item.difference)} />（{(Number(item.ratio) * 100).toFixed(2)}%，阈值 {Number(item.limit) * 100}%）</>
  );
  if (item.rule_id !== "T01" && item.rule_id !== "BUD01") return null;
  return (
    <>{item.rule_id === "BUD01" ? "累计使用" : "单晚最高"} <Money value={Number(item.observed)} />
      ，上限 <Money value={Number(item.limit)} />
      {item.action === "comment_required" && <>，超出 <Money value={Number(item.difference)} /></>}</>
  );
}

export function RequestDetailPanel({ detail }: { detail: RequestDetail }) {
  const inv = detail.invoice_data;
  const chain = detail.approval_chain ?? [];
  const records = detail.approval_records ?? [];
  const basis = detail.policy_basis ?? [];
  const report = detail.risk_report;
  // 作用：含结构化证据的检查已在报告中展示，其余原检查与历史记录照常显示。
  const checks = (detail.compliance_checks ?? []).filter((c) => !report || !c.rule_id);
  const advance = detail.advance_application;
  // #A 多票批：tickets = 被接受并入审的票（单票请求=1；老数据无 tickets → [] 走单票视图）
  const tickets = detail.tickets ?? [];
  const multi = tickets.length > 1;
  const rejected = detail.rejected ?? [];
  const total = detail.total_amount ?? null;

  return (
    <div className="request-detail">
      {/* 单据头：单号 + 状态 + 当前步骤 */}
      <div style={{ marginBottom: 12 }}>
        <span style={{ fontWeight: 600, fontSize: 16 }}>{detail.request_id}</span>{" "}
        <StatusTag status={detail.status} />
        <span className="current-step">
          当前：<StepText step={detail.current_step} />
        </span>
      </div>

      {/* 流程进度条（按状态点亮到哪一步） */}
      <Steps
        size="small"
        current={
          detail.status === "approved" || detail.status === "paid" || detail.status === "voided"
            ? 3
            : detail.current_step === "review"
              ? 1
              : 2
        }
        items={CHAIN_STEPS.map((t) => ({ title: t }))}
        style={{ marginBottom: 16 }}
      />

      {/* 退回原因（如有） */}
      {detail.return_reason && (
        <Alert
          type={detail.status === "returned" ? "warning" : "error"}
          showIcon
          message={detail.return_reason.message}
          description={`建议：${detail.return_reason.suggestion}`}
          style={{ marginBottom: 12 }}
        />
      )}

      {/* #A 被拒票据（不进本单审批；退回原因即重传依据，报销人核对后另建单重传） */}
      {rejected.length > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          className="risk-evidence"
          message={`本次提交有 ${rejected.length} 张票据未通过（未进入审批）`}
          description={
            <List
              size="small"
              dataSource={rejected}
              renderItem={(r) => (
                <List.Item>
                  <div>
                    <StatusTag status="rejected" /> {r.upload_index && <b>#{r.upload_index} {r.rule_id} </b>}<b>{r.file_name || r.invoice_no || "票据"}</b>（{r.invoice_no || "未识别票号"}）{" "}
                    <Money value={r.amount} />
                    <TicketSource ticket={r} />
                    {/* #93 被拒票也可核看原件（重传依据不只文字） */}
                    <OriginalLink detail={detail} objectKey={r.invoice_input?.object_key} />
                    <div style={{ whiteSpace: "pre-wrap", color: "var(--ant-color-text-secondary)" }}>
                      {r.message}
                      {r.suggestion ? `；建议：${r.suggestion}` : ""}
                    </div>
                  </div>
                </List.Item>
              )}
            />
          }
        />
      )}

      {report ? (
        <Card className="risk-evidence" size="small" title="审核证据" style={{ marginBottom: 12 }}>
          <b>需批注 {report.review_count} 项 · 提示 {report.notice_count} 项 · 拒收 {rejected.length} 张</b>
          <List size="small" dataSource={report.items} renderItem={(item) => (
            <List.Item>
              <div>
                {item.action === "not_applicable" ? <Tag>不适用</Tag> : <StatusTag status={item.action} />}
                <b>{item.rule_id} {item.upload_index ? "第 " + item.upload_index + " 张" : "整单"}</b>{" "}
                <RiskValues item={item} requestId={detail.request_id} />
                <div>{item.app_id && item.app_id + " · "}{item.basis} · {item.clause_ref}</div>
                {["comment_required", "notice"].includes(item.action) && <div>{item.suggestion}</div>}
              </div>
            </List.Item>
          )} />
          <div><Tag color="blue">{detail.policy_version}</Tag>{report.policy.scope}，每晚上限 <Money value={report.policy.hotel_daily_limit} /></div>
          <div>{report.policy.difference}{report.policy.exception}（{report.policy.clause_refs.exception}）</div>
        </Card>
      ) : !detail.policy_version && detail.summary && !rejected.some((r) => r.ticket_ref) ? (
        <Alert type="info" message="旧版单据，仅保留原检查结果" style={{ marginBottom: 12 }} />
      ) : null}

      {/* #A 多票批：票据明细表（票面合计 = 本单入审总额 = 审批链/预算/通知金额口径） */}
      {multi ? (
        <Card size="small" title={`票据明细（${tickets.length} 张入审）`} style={{ marginBottom: 12 }}>
          <Table
            size="small"
            scroll={{ x: 800 }}
            rowKey={(t) => t.ticket_ref ?? t.invoice_data.invoice_no}
            pagination={false}
            dataSource={tickets}
            columns={[
              { title: "#", width: 40, render: (_, t, i) => t.upload_index ?? i + 1 },
              { title: "文件及发票号码", render: (_, t) => (
                <div style={{ overflowWrap: "anywhere" }}>
                  {t.file_name && <b>{t.file_name}</b>}
                  <div>{t.invoice_data.invoice_no}</div>
                  <TicketSource ticket={t} />
                </div>
              ) },
              { title: "类型", dataIndex: ["invoice_data", "invoice_type"] },
              { title: "开票日期", dataIndex: ["invoice_data", "date"], width: 110 },
              {
                title: "金额",
                width: 110,
                align: "right",
                render: (_, t) => <Money value={t.invoice_data.amount} />,
              },
              {
                title: "风险",
                render: (_, t) =>
                  (t.invoice_data.risk_flags?.length ?? 0) > 0 ? (
                    <><StatusTag status="notice" /> {t.invoice_data.risk_flags?.[0]}</>
                  ) : (
                    <span style={{ color: "var(--ant-color-text-secondary)" }}>—</span>
                  ),
              },
              // #93 原件取用：每票可新标签查看/下载对象存储副本（老数据无 object_key 则不渲染列内容）
              {
                title: "原件",
                width: 90,
                render: (_, t) => (
                  <OriginalLink detail={detail} objectKey={t.invoice_input?.object_key} />
                ),
              },
            ]}
            summary={() => (
              <Table.Summary.Row>
                <Table.Summary.Cell index={0} colSpan={4}>
                  <b>票面合计（本单入审金额）</b>
                </Table.Summary.Cell>
                <Table.Summary.Cell index={4} align="right">
                  <Money value={total ?? tickets.reduce((s, t) => s + (t.invoice_data.amount ?? 0), 0)} />
                </Table.Summary.Cell>
              </Table.Summary.Row>
            )}
          />
        </Card>
      ) : inv ? (
        <Card size="small" title="发票信息" style={{ marginBottom: 12 }}>
          <Descriptions column={{ xs: 1, sm: 2, md: 2, lg: 2, xl: 2, xxl: 2 }} size="small">
            <Descriptions.Item label="发票号码">{inv.invoice_no}</Descriptions.Item>
            <Descriptions.Item label="发票类型">{inv.invoice_type}</Descriptions.Item>
            <Descriptions.Item label="开票日期">{inv.date}</Descriptions.Item>
            <Descriptions.Item label="票面金额"><Money value={inv.amount} /></Descriptions.Item>
            <Descriptions.Item label="项目" span={2}>
              {inv.title}
            </Descriptions.Item>
          </Descriptions>
          {tickets[0]?.upload_index && (
            <div>第 {tickets[0].upload_index} 张 · {tickets[0].file_name}<TicketSource ticket={tickets[0]} /></div>
          )}
          {!report && inv.risk_flags?.map((f) => (
            <div key={f}><StatusTag status="notice" /> {f}</div>
          ))}
          {/* #93 单票（新模型票据仍在 tickets[0]）：原件查看/下载 */}
          <div style={{ marginTop: 8 }}>
            <OriginalLink detail={detail} objectKey={tickets[0]?.invoice_input?.object_key ?? detail.original_key ?? undefined} />
          </div>
        </Card>
      ) : null}

      {/* Agent 审核总结 */}
      <Card size="small" title="Agent 审核总结" style={{ marginBottom: 12 }}>
        <div style={{ whiteSpace: "pre-wrap" }}>{detail.summary}</div>
      </Card>

      {/* 政策依据（RAG 检索到的制度条款） */}
      {basis.length > 0 && (
        <Card size="small" title="政策依据（制度条款检索）" style={{ marginBottom: 12 }}>
          <List
            size="small"
            dataSource={basis}
            renderItem={(hit) => (
              <List.Item>
                <div>
                  <Tag color="blue">{hit.clause_id}</Tag>
                  <div style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{hit.text}</div>
                </div>
              </List.Item>
            )}
          />
        </Card>
      )}

      {/* 合规检查 */}
      {checks.length > 0 && (
        <Card size="small" title="合规检查" style={{ marginBottom: 12 }}>
          <List
            size="small"
            dataSource={checks}
            renderItem={(c) => (
              <List.Item>
                {/* 业务：原有合规检查未通过时，批准必须批注，区别于逐票拒收和金额提示。 */}
                <StatusTag status={c.passed ? "passed" : "comment_required"} />
                <span>{c.item}：{c.detail}</span>
              </List.Item>
            )}
          />
        </Card>
      )}

      {/* 事前申请 + 审批链 + 审批记录 */}
      <Descriptions column={1} size="small" bordered style={{ marginBottom: 12 }}>
        <Descriptions.Item label="事前申请">
          {advance ? (
            <div>
              {advance.app_id}（{advance.start_date} 至 {advance.end_date}，{advance.purpose}）
              <div className="budget">
                <div>申请预算<Money value={advance.estimated_amount} /></div>
                {advance.reserved_amount != null && (
                  <>
                    <div>提交前占用<Money value={advance.reserved_amount} /></div>
                    <div>提交前余额<Money value={remainingAmount(advance)} balance /></div>
                  </>
                )}
              </div>
            </div>
          ) : (
            "无"
          )}
        </Descriptions.Item>
        <Descriptions.Item label="审批链">
          {chain.map((n) => `${n.role}(${n.name})`).join(" → ") || "—"}
        </Descriptions.Item>
      </Descriptions>

      {records.length > 0 && (
        <Card size="small" title="审批记录" style={{ marginBottom: 12 }}>
          <Timeline
            items={records.map((r) => ({
              color: r.decision === "approve" || r.decision === "pay" ? "green" : "red",
              children: (
                <div>
                  <b>{r.role}</b> ·{" "}
                  {r.decision === "approve"
                    ? "批准"
                    : r.decision === "return"
                      ? "退回"
                      : r.decision === "pay"
                        ? "打款"
                        : "作废"}
                  {r.comment ? ` · ${r.comment}` : ""}
                  <div style={{ color: "var(--ant-color-text-secondary)", fontSize: 12 }}>
                    操作人 {r.actor} · {r.time}
                  </div>
                </div>
              ),
            }))}
          />
        </Card>
      )}

      {/* 留痕（通知 + 邮件） */}
      {(detail.messages.length > 0 || detail.emails.length > 0) && (
        <Collapse
          size="small"
          items={[
            {
              key: "trace",
              label: `通知 / 邮件留痕（${detail.messages.length + detail.emails.length}）`,
              children: (
                <List
                  size="small"
                  dataSource={[
                    ...detail.messages.map((m) => `[通知] ${m.to_role} | ${m.content}`),
                    ...detail.emails.map((e) => `[邮件] → ${e.to_address} | ${e.subject}`),
                  ]}
                  renderItem={(item) => (
                    <List.Item>
                      <div style={{ whiteSpace: "pre-wrap" }}>{item}</div>
                    </List.Item>
                  )}
                />
              ),
            },
          ]}
        />
      )}
    </div>
  );
}
