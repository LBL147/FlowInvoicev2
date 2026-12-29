import type { AdvanceApplication } from "../api/types";

export const YUAN = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 业务：优先读接口余额。旧申请没有余额字段时才按原有预算减占用。 */
export function remainingAmount(application: AdvanceApplication) {
  return application.remaining_amount ?? application.estimated_amount - (application.reserved_amount ?? 0);
}

/** 金额只作展示，未知金额与零分开。超预算保留负值并说明差额。 */
export function Money({ value, balance = false }: { value: number | null; balance?: boolean }) {
  if (value == null) return <span className="money">—</span>;
  const over = balance && value < 0;
  return (
    <span className={over ? "money over" : "money"}>
      ¥{YUAN.format(value)}
      {over && <small>已超预算 {YUAN.format(-value)} 元</small>}
    </span>
  );
}
