import {
  TeamOutlined, KeyOutlined, ApartmentOutlined, SafetyCertificateOutlined, UserSwitchOutlined, HistoryOutlined, SettingOutlined,
  AppstoreOutlined, AuditOutlined, CalendarOutlined, ExperimentOutlined, FileAddOutlined, LogoutOutlined,
  MenuFoldOutlined, MenuUnfoldOutlined, PieChartOutlined, ProfileOutlined, WalletOutlined, CommentOutlined,
} from "@ant-design/icons";
import { App as AntApp, Avatar, Button, Drawer, Empty, Grid, Layout, Menu } from "antd";
import { useEffect, useRef, useState } from "react";
import { MessageCenter } from "./components/MessageCenter";
import { Brand } from "./components/Brand";
import { RoleProvider, useRole } from "./context/RoleContext";
import { AdvancePage } from "./pages/AdvancePage";
import { DashboardPage } from "./pages/DashboardPage";
import { FinancePage } from "./pages/FinancePage";
import { MyRequestsPage } from "./pages/MyRequestsPage";
import { ReviewPage } from "./pages/ReviewPage";
import { SubmitPage } from "./pages/SubmitPage";
import type { ProcessStatus } from "./api/types";
import { WorkbenchPage } from "./pages/WorkbenchPage";
import { FinanceChatPage } from "./pages/FinanceChatPage";
import { UsersPage, UserDialog } from "./pages/UsersPage";
import { OrganizationPanel } from "./pages/OrganizationPanel";
import { AuditPage } from "./pages/AuditPage";
import { SettingsPage } from "./pages/SettingsPage";

// 作用：只在当前会话内传递列表筛选、手选申请或原单号，页面重新从授权接口读取数据。
type Destination = {
  key: string;
  status?: ProcessStatus;
  requestId?: string;
  parentId?: string;
  appId?: string;
};
export interface PageProps {
  target: Destination;
  navigate: (target: Destination) => void;
}

const PAGES = [
  { key: "home", label: "工作台", icon: <AppstoreOutlined />, permission: "", Page: WorkbenchPage },
  { key: "assistant", label: "财务助手", icon: <CommentOutlined />, permission: "", Page: FinanceChatPage },
  { key: "submit", label: "提交报销", icon: <FileAddOutlined />, permission: "reimburse.submit", Page: SubmitPage },
  { key: "review", label: "审批中心", icon: <AuditOutlined />, permission: "requests.assigned", Page: ReviewPage },
  { key: "finance", label: "出纳端", icon: <WalletOutlined />, permission: "requests.finance", Page: FinancePage },
  { key: "dashboard", label: "财务看板", icon: <PieChartOutlined />, permission: "dashboard.overview", Page: DashboardPage },
  { key: "mine", label: "我的报销", icon: <ProfileOutlined />, permission: "requests.own", Page: MyRequestsPage },
  { key: "advance", label: "事前申请", icon: <CalendarOutlined />, permission: "advance.create", Page: AdvancePage },
  { key: "users", label: "用户管理", icon: <TeamOutlined />, permission: "system.manage", Page: UsersPage },
  { key: "departments", label: "部门管理", icon: <ApartmentOutlined />, permission: "system.manage",
    Page: () => <OrganizationPanel section="部门管理" /> },
  { key: "roles", label: "角色与权限", icon: <SafetyCertificateOutlined />, permission: "system.manage",
    Page: () => <OrganizationPanel section="角色与权限" /> },
  { key: "assignments", label: "审批指派", icon: <UserSwitchOutlined />, permission: "system.manage",
    Page: () => <OrganizationPanel section="审批指派" /> },
  { key: "settings", label: "系统设置", icon: <SettingOutlined />, permission: "system.manage", Page: SettingsPage },
  { key: "audit", label: "审计日志", icon: <HistoryOutlined />, permission: "system.manage", Page: AuditPage },
];

/** 菜单与实际挂载页面使用同一份权限过滤结果，空授权不加载业务数据。 */
function Shell() {
  const { user, can, signOut } = useRole();
  const { message } = AntApp.useApp();
  const [target, navigate] = useState<Destination>(() => ({ key: history.state?.management ?? "home" }));
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const narrow = !Grid.useBreakpoint().lg;
  const [changing, setChanging] = useState(false);
  // 业务：纯管理权限不能挂载工作台或财务助手。
  const authorized = PAGES.some((item) => item.permission && item.permission !== "system.manage" && can(item.permission));
  const visible = PAGES.filter((item) => item.permission ? can(item.permission) : authorized);
  const selected = visible.find((item) => item.key === target.key) ?? visible[0];
  const Page = selected?.Page;
  const title = selected?.label ?? "业务导航";
  const items = (management: boolean) => visible.filter(item => (item.permission === "system.manage") === management)
    .map(({ key, label, icon }) => ({ key, label, icon, "aria-label": label }));
  const compact = !narrow && collapsed;

  // 作用：刷新仅恢复已授权的管理页，不持久化查询条件和身份。
  useEffect(() => {
    history.replaceState(selected?.permission === "system.manage" ? { management: selected.key } : null, "");
  }, [selected]);

  // 作用：跨断点只重置临时菜单，保留当前页、未提交表单与桌面折叠偏好。
  useEffect(() => { setOpen(false); }, [narrow]);
  useEffect(() => { window.scrollTo(0, 0); }, [target]);

  // 作用：等菜单项的 Enter 事件完成后还焦，避免同一次按键再次打开菜单。
  function closeMenu() {
    setOpen(false);
    requestAnimationFrame(() => menuToggle.current?.focus({ preventScroll: true }));
  }

  async function handleLogout() {
    setBusy(true);
    try {
      await signOut();
    } catch (error) {
      // 业务：未能撤销服务端会话时保留重试入口，不显示退出成功。
      message.error((error as Error).message);
      setBusy(false);
    }
  }

  // 业务：仅展示当前项目实际使用的模拟服务，不推断模型或队列状态。
  const mode = <span className="run-mode"><ExperimentOutlined /> 模拟验真 · 模拟付款</span>;
  const navigation = (
    <nav aria-label="业务导航" className="navigation">
      <Brand compact={!narrow && collapsed} />
      {authorized && <div className="nav-caption">{!compact && "业务导航"}</div>}
      <Menu
        theme="dark"
        mode="inline"
        selectedKeys={selected ? [selected.key] : []}
        items={[...items(false), can("system.manage") ? {
          key: "system", type: "group", label: compact ? null : "系统管理", children: items(true),
        } : null]}
        onClick={({ key, domEvent }) => {
          if (key !== selected?.key) navigate({ key });
          if (narrow) {
            // 作用：抽屉销毁会把焦点还给按钮，阻止同一次 Enter 默认激活它。
            domEvent.preventDefault();
            closeMenu();
          }
        }}
      />
      {narrow && mode}
    </nav>
  );

  return (
    <Layout className="shell" hasSider={!narrow}>
      {narrow ? (
        <Drawer placement="left" width={252} open={open} onClose={closeMenu}
          aria-label="业务导航" rootClassName="nav-drawer" destroyOnHidden>
          {navigation}
        </Drawer>
      ) : (
        <Layout.Sider className="sidebar" width={224} collapsedWidth={76} collapsed={collapsed}>
          {navigation}
        </Layout.Sider>
      )}
      <Layout>
        <Layout.Header className="topbar">
          <Button ref={menuToggle} type="text" className="menu-toggle" aria-expanded={narrow ? open : !collapsed}
            aria-label={narrow ? "打开菜单" : collapsed ? "展开菜单" : "收起菜单"}
            icon={narrow || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => narrow ? setOpen(true) : setCollapsed(!collapsed)} />
          <h1>{title}</h1>
          {mode}
          {authorized && <MessageCenter />}
          <div className="identity">
            <Avatar size={36}>{user.name[0]}</Avatar>
            <div><strong>{user.name}</strong><small>{user.dept} · {user.employee_id}</small></div>
          </div>
          <Button type="text" aria-label="修改密码" title="修改密码" icon={<KeyOutlined />} onClick={() => setChanging(true)}>
            {!narrow && "修改密码"}
          </Button>
          <Button type="text" aria-label="退出登录" icon={<LogoutOutlined />} loading={busy} onClick={handleLogout}>
            {narrow ? "退出" : "退出登录"}
          </Button>
        </Layout.Header>
        {changing && <UserDialog action="change" close={() => setChanging(false)} />}
        <Layout.Content className="workspace">
          {Page ? <Page target={target} navigate={navigate} /> : <Empty description="当前账号暂无可用业务权限" />}
        </Layout.Content>
      </Layout>
    </Layout>
  );
}

export default function App() {
  return <RoleProvider><Shell /></RoleProvider>;
}
