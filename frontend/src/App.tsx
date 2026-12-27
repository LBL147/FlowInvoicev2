import {
  AuditOutlined, CalendarOutlined, ExperimentOutlined, FileAddOutlined, LogoutOutlined,
  MenuFoldOutlined, MenuUnfoldOutlined, ProfileOutlined, WalletOutlined,
} from "@ant-design/icons";
import { App as AntApp, Avatar, Button, Drawer, Empty, Grid, Layout, Menu } from "antd";
import { useEffect, useState } from "react";
import { Brand } from "./components/Brand";
import { RoleProvider, useRole } from "./context/RoleContext";
import { AdvancePage } from "./pages/AdvancePage";
import { FinancePage } from "./pages/FinancePage";
import { MyRequestsPage } from "./pages/MyRequestsPage";
import { ReviewPage } from "./pages/ReviewPage";
import { SubmitPage } from "./pages/SubmitPage";

const PAGES = [
  { key: "submit", label: "提交报销", icon: <FileAddOutlined />, permission: "reimburse.submit", Page: SubmitPage },
  { key: "review", label: "审批中心", icon: <AuditOutlined />, permission: "requests.assigned", Page: ReviewPage },
  { key: "finance", label: "出纳端", icon: <WalletOutlined />, permission: "requests.finance", Page: FinancePage },
  { key: "mine", label: "我的报销", icon: <ProfileOutlined />, permission: "requests.own", Page: MyRequestsPage },
  { key: "advance", label: "事前申请", icon: <CalendarOutlined />, permission: "advance.create", Page: AdvancePage },
];

/** 菜单与实际挂载页面使用同一份权限过滤结果，空授权不加载业务数据。 */
function Shell() {
  const { user, can, signOut } = useRole();
  const { message } = AntApp.useApp();
  const [page, setPage] = useState("");
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const narrow = !Grid.useBreakpoint().lg;
  const visible = PAGES.filter((item) => can(item.permission));
  const selected = visible.find((item) => item.key === page) ?? visible[0];
  const Page = selected?.Page;
  const title = selected?.label ?? "业务导航";

  // 作用：跨断点只重置临时菜单，保留当前页、未提交表单与桌面折叠偏好。
  useEffect(() => { setOpen(false); }, [narrow]);
  useEffect(() => { window.scrollTo(0, 0); }, [page]);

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
      <div className="nav-caption">{narrow || !collapsed ? "业务导航" : null}</div>
      <Menu
        theme="dark"
        mode="inline"
        selectedKeys={selected ? [selected.key] : []}
        items={visible.map(({ key, label, icon }) => ({ key, label, icon, "aria-label": label }))}
        onClick={({ key }) => { setPage(key); setOpen(false); }}
      />
      {narrow && mode}
    </nav>
  );

  return (
    <Layout className="shell" hasSider={!narrow}>
      {narrow ? (
        <Drawer placement="left" width={252} open={open} onClose={() => setOpen(false)}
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
          <Button type="text" className="menu-toggle" aria-expanded={narrow ? open : !collapsed}
            aria-label={narrow ? "打开菜单" : collapsed ? "展开菜单" : "收起菜单"}
            icon={narrow || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => narrow ? setOpen(true) : setCollapsed(!collapsed)} />
          <h1>{title}</h1>
          {mode}
          <div className="identity">
            <Avatar size={36}>{user.name[0]}</Avatar>
            <div><strong>{user.name}</strong><small>{user.dept} · {user.employee_id}</small></div>
          </div>
          <Button type="text" aria-label="退出登录" icon={<LogoutOutlined />} loading={busy} onClick={handleLogout}>
            {narrow ? "退出" : "退出登录"}
          </Button>
        </Layout.Header>
        <Layout.Content className="workspace">
          {Page ? <Page /> : <Empty description="当前账号暂无可用业务权限" />}
        </Layout.Content>
      </Layout>
    </Layout>
  );
}

export default function App() {
  return <RoleProvider><Shell /></RoleProvider>;
}
