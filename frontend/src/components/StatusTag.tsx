import {
  CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, EditOutlined, InfoCircleOutlined,
  MinusCircleOutlined, RollbackOutlined, WalletOutlined,
} from "@ant-design/icons";
import { Tag } from "antd";
import type { ReactNode } from "react";

const STATUS_MAP: Record<string, [string, string, ReactNode]> = {
  in_review: ["processing", "审批中", <ClockCircleOutlined />],
  returned: ["error", "已退回", <RollbackOutlined />],
  approved: ["success", "已批准", <CheckCircleOutlined />],
  paid: ["success", "已打款", <WalletOutlined />],
  voided: ["default", "已作废", <MinusCircleOutlined />],
  active: ["success", "有效", <CheckCircleOutlined />],
  expired: ["default", "已过期", <ClockCircleOutlined />],
  used: ["processing", "已核销（旧）", <CheckCircleOutlined />],
  failed: ["error", "处理失败", <CloseCircleOutlined />],
  rejected: ["error", "拒收", <CloseCircleOutlined />],
  comment_required: ["warning", "需批注", <EditOutlined />],
  notice: ["processing", "提示", <InfoCircleOutlined />],
  passed: ["success", "通过", <CheckCircleOutlined />],
};

const STEP_MAP: Record<string, string> = {
  review: "待审核人复核",
  leader_decision: "待领导决策",
  done: "流程结束",
};

/** 不依赖颜色传达业务含义。未知状态保留原值，不能推断为通过。 */
export function StatusTag({ status }: { status: string }) {
  const [color, label, icon] = STATUS_MAP[status] ?? ["default", status, <InfoCircleOutlined />];
  return <Tag className="status" bordered={false} color={color} icon={icon}>{label}</Tag>;
}

export function StepText({ step }: { step: string }) {
  return <span>{STEP_MAP[step] ?? (step || "—")}</span>;
}
