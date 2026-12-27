/** 登录、侧栏和窄屏菜单共用的折页标志。 */
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className="brand" aria-label="FlowInvoice">
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path d="M3 4h30l-6 8H11v16l-8 5z" fill="#52ddc2" />
        <path d="M11 16h14l-6 8h-8z" fill="#fff" />
        <path d="M3 4h15l-7 8z" fill="#b3f6e7" />
      </svg>
      {!compact && "FlowInvoice"}
    </div>
  );
}
