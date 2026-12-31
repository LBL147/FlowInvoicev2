import { CheckCircleOutlined, MinusCircleOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, StopOutlined } from "@ant-design/icons";
import { Alert, App, Button, Card, Empty, Form, Input, Modal, Select, Space, Table, Tabs, Tag } from "antd";
import { useCallback, useState } from "react";
import { changePassword, createUser, editUser, listUsers, openAccount, resetPassword, setAccountStatus } from "../api/client";
import type { EmployeeProfile, ManagedUser, UserDirectory, UserFilters } from "../api/types";
import { Retry } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";
import { OrganizationPanel, RoleDialog } from "./OrganizationPanel";
import "./users.css";

const states = {
  enabled: { label: "已启用", icon: <CheckCircleOutlined />, color: "success" },
  disabled: { label: "已停用", icon: <StopOutlined />, color: "error" },
  unopened: { label: "未开通", icon: <MinusCircleOutlined />, color: "default" },
};
const titles = {
  create: "新增员工", edit: "编辑资料", open: "开通账号", reset: "重置密码",
  disable: "停用账号", enable: "启用账号", change: "修改密码",
};
type Operation = { action: "create" } | {
  action: "edit" | "open" | "reset" | "disable" | "enable"; row: ManagedUser;
};
type DialogProps = { close: () => void } & (
  { action: "change" } | (Operation & { directory: UserDirectory; reload: () => void })
);
const options = (values?: string[]) => values?.map(value => ({ label: value, value }));

/** 列表只接收档案投影。未开户、已停用与已启用各自提供可用操作。 */
export function UsersPage() {
  const [section, select] = useState("员工管理");
  return <>
    <Tabs activeKey={section} onChange={select}
      items={["员工管理", "部门管理", "角色与权限", "审批指派"].map(label => ({ label, key: label }))} />
    {section === "员工管理" ? <Employees /> : <OrganizationPanel section={section} />}
  </>;
}

function Employees() {
  const [roles, setRoles] = useState<ManagedUser>();
  const { user } = useRole();
  const [filters, setFilters] = useState<UserFilters>({});
  const [form] = Form.useForm<UserFilters>();
  const [operation, setOperation] = useState<Operation>();
  const load = useCallback(() => listUsers(filters), [filters]);
  const { data, error, loading, reload } = useRecords(load);

  return (
    <div className="page-stack">
      <Card className="table-card users-card" title={data ? `员工档案（${data.items.length}）` : "员工档案"}
        extra={<Space>
          <Button icon={<ReloadOutlined />} aria-label="刷新" title="刷新" onClick={reload} />
          <Button type="primary" icon={<PlusOutlined />} disabled={!data}
            onClick={() => setOperation({ action: "create" })}>新增员工</Button>
        </Space>}>
        <Form form={form} className="users-filters" onFinish={setFilters}>
          <Form.Item name="employee_id"><Input aria-label="工号" placeholder="工号" allowClear /></Form.Item>
          <Form.Item name="name"><Input aria-label="姓名" placeholder="姓名" allowClear /></Form.Item>
          <Form.Item name="dept"><Select aria-label="部门" placeholder="全部部门" allowClear options={options(data?.departments)} /></Form.Item>
          <Form.Item name="status"><Select aria-label="账号状态" placeholder="全部状态" allowClear
            options={Object.entries(states).map(([value, state]) => ({ value, label: state.label }))} /></Form.Item>
          <Space>
            <span className="scroll-help">横滑表格查看操作</span>
            <Button type="primary" icon={<SearchOutlined />} htmlType="submit">查询</Button>
            <Button onClick={() => { form.resetFields(); setFilters({}); }}>重置</Button>
          </Space>
        </Form>
        {error ? <Retry error={error} reload={reload} /> :
          <Table<ManagedUser> rowKey="id" dataSource={data?.items} loading={loading} scroll={{ x: 940 }}
            pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
            locale={{ emptyText: loading ? null : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的员工" /> }}
            columns={[
              { title: "工号", dataIndex: "id", width: 120 },
              { title: "姓名", dataIndex: "name" },
              { title: "部门", dataIndex: "dept", render: value => value || "—" },
              { title: "直属上级", dataIndex: "manager_name", render: value => value || "—" },
              { title: "账号状态", width: 130, render: (_, row) => {
                const state = states[row.status];
                return <Tag color={state.color} icon={state.icon}>{state.label}</Tag>;
              } },
              { title: "操作", width: 306, render: (_, row) => (
                <Space size="middle">
                  <Button type="link" onClick={() => setOperation({ action: "edit", row })}>编辑</Button>
                  {row.status === "unopened" ?
                    <Button type="link" onClick={() => setOperation({ action: "open", row })}>开通账号</Button> :
                    <>
                      <Button type="link" onClick={() => setRoles(row)}>角色</Button>
                      {row.id !== user.employee_id &&
                        <Button type="link" onClick={() => setOperation({ action: "reset", row })}>重置密码</Button>}
                      {row.status === "enabled" ?
                        <Button type="link" danger onClick={() => setOperation({ action: "disable", row })}>停用</Button> :
                        <Button type="link" onClick={() => setOperation({ action: "enable", row })}>启用</Button>}
                    </>}
                </Space>
              ) },
            ]} />}
      </Card>
      {roles && <RoleDialog row={roles} close={() => setRoles(undefined)} reload={reload} />}
      {operation && data && <UserDialog {...operation} directory={data} reload={reload} close={() => setOperation(undefined)} />}
    </div>
  );
}

type Fields = EmployeeProfile & { employee_id: string; manager: string; current_password: string; password: string };

/** 弹窗随操作挂载，关闭时释放表单。确认密码只用于本地比对。 */
export function UserDialog(props: DialogProps) {
  const { action, close } = props;
  const { user, sessionEnded } = useRole();
  const { message } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const row = "row" in props ? props.row : undefined;
  const directory = "directory" in props ? props.directory : undefined;
  const profile = action === "create" || action === "edit";
  const opening = action === "create" || action === "open";
  const hasPassword = opening || action === "reset" || action === "change";
  const dept = Form.useWatch("dept", form) ?? row?.dept;
  const managers = directory?.managers.filter(m => m.id !== row?.id && m.dept === dept)
    .map(m => ({ value: m.id, label: m.name + " · " + m.id }));

  async function submit(values: Fields) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (props.action === "change") {
        await changePassword(values.current_password, values.password);
        sessionEnded("密码已修改，请使用新密码登录");
        return;
      }
      if (props.action === "create" || props.action === "edit") {
        const fields = {
          name: values.name.trim(), dept: values.dept, manager: values.manager || null,
          email: values.email?.trim() || null, grade: values.grade || null,
        };
        if (props.action === "create") await createUser(values.employee_id, fields, values.password);
        else await editUser(props.row.id, fields);
      } else if (props.action === "open") {
        await openAccount(props.row.id, values.manager, values.password);
      } else if (props.action === "reset") {
        await resetPassword(props.row.id, values.password);
      } else {
        await setAccountStatus(props.row.id, props.action === "enable");
      }
      if (row?.id === user.employee_id && action === "disable") {
        sessionEnded("账号已停用");
        return;
      }
      message.success({ key: "management", content: titles[action] + "成功" });
      close();
      if (row?.id === user.employee_id && action === "edit") window.location.reload();
      else props.reload();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal open title={titles[action]} onCancel={close} onOk={form.submit} confirmLoading={busy}
      width={profile ? 560 : 440} maskClosable={!busy} keyboard={!busy} closable={!busy}
      cancelButtonProps={{ disabled: busy }} okButtonProps={{ danger: action === "disable" }}
      okText={action === "edit" ? "保存" : "确认" + titles[action]} className="user-dialog">
      {row && <p className="user-target">{row.name} · {row.id}</p>}
      {opening && <Alert showIcon type="info" message="以工号登录，开通普通员工账号。直属上级负责首审。" />}
      {action === "disable" && <Alert showIcon type="warning" message="停用后所有设备立即下线，历史单据和操作记录保留。" />}
      {action === "enable" && <p>启用后可使用原密码重新登录，已退出的会话不会恢复。</p>}
      {(action === "change" || action === "reset") && <Alert showIcon type="info" message="密码变更后，所有设备都需要重新登录。" />}
      <Form name="profile" form={form} layout="vertical" disabled={busy} onFinish={submit} requiredMark="optional"
        initialValues={row ?? { grade: directory?.grades.includes("普通员工") ? "普通员工" : undefined }}>
        <div className={profile ? "user-fields" : undefined}>
          {action === "create" && <Form.Item name="employee_id" label="工号"
            rules={[{ required: true, pattern: /^[A-Za-z0-9_-]{1,64}$/, message: "请输入字母、数字、下划线或短横线" }]}>
            <Input maxLength={64} autoComplete="off" autoFocus />
          </Form.Item>}
          {profile && <>
            <Form.Item name="name" label="姓名" rules={[{ required: true, whitespace: true, message: "请输入姓名" }]}>
              <Input maxLength={64} />
            </Form.Item>
            <Form.Item name="dept" label="部门" rules={[{ required: true, message: "请选择部门" }]}>
              <Select options={options(directory?.departments)} placeholder="选择已有部门" onChange={() => form.setFieldValue("manager", undefined)} />
            </Form.Item>
          </>}
          {(profile || opening) && <Form.Item name="manager" label="直属上级"
            rules={[{ required: opening || row?.needs_manager, message: "请选择直属上级" }]}>
            <Select showSearch optionFilterProp="label" allowClear options={managers} disabled={!dept || busy}
              notFoundContent="请先调入已获授权的复核人" placeholder="选择同部门复核人" />
          </Form.Item>}
          {profile && <>
            <Form.Item name="grade" label="职级"><Select allowClear options={options(directory?.grades)} placeholder="选择职级" /></Form.Item>
            <Form.Item name="email" label="邮箱" rules={[{ type: "email", message: "请输入有效邮箱" }]}>
              <Input maxLength={254} autoComplete="off" />
            </Form.Item>
          </>}
        </div>
        {action === "change" && <Form.Item name="current_password" label="当前密码" rules={[{ required: true, message: "请输入当前密码" }]}>
          <Input.Password autoComplete="current-password" maxLength={1024} />
        </Form.Item>}
        {hasPassword && <>
          <Form.Item name="password" label={opening ? "初始密码" : "新密码"}
            rules={[{ required: true, whitespace: true, min: 12, max: 1024, message: "请输入 12 至 1024 个字符，不能全为空白" }]}>
            <Input.Password autoComplete="new-password" placeholder="至少 12 个字符" maxLength={1024} />
          </Form.Item>
          <Form.Item name="confirmation" label="确认密码" dependencies={["password"]}
            rules={[{ required: true, message: "请再次输入密码" }, ({ getFieldValue }) => ({
              validator: (_, value) => !value || value === getFieldValue("password") ? Promise.resolve() : Promise.reject(new Error("两次输入的密码不一致")),
            })]}>
            <Input.Password autoComplete="new-password" maxLength={1024} onPressEnter={form.submit} />
          </Form.Item>
        </>}
      </Form>
      {error && <Alert type="error" showIcon message={error} />}
    </Modal>
  );
}
