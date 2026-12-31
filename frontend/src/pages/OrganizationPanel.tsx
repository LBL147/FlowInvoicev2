import { PlusOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import { Alert, App, Button, Card, Empty, Form, Input, Modal, Select, Space, Spin, Table, Tag, Typography } from "antd";
import { useState } from "react";
import { assignPosition, disableDepartment, getOrganization, saveDepartment, setRole } from "../api/client";
import type { Department, ManagedUser, Organization, Position } from "../api/types";
import { Retry } from "../components/RequestTable";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";

type Dialog = { action: "新建部门" } | { action: "部门改名" | "停用部门"; dept: Department }
  | { action: "指派终审人" | "指派付款人"; position: Position };
type Controls = { close: () => void; reload: () => void };

function useChange({ close, reload }: Controls) {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(change: () => Promise<Response>) {
    if (busy) return;
    setBusy(true);
    try {
      await change();
      close();
      reload();
      void message.success({ key: "management", content: "变更已保存" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return { busy, save, error };
}

function OrganizationDialog(props: Controls & Dialog) {
  const { action, close } = props;
  const position = "position" in props ? props.position : undefined;
  const dept = "dept" in props ? props.dept : undefined;
  const [form] = Form.useForm<{ value: string }>();
  const { save, busy, error } = useChange(props);
  const disable = action === "停用部门";
  return <Modal open title={action} onCancel={close} onOk={form.submit} confirmLoading={busy}
    okText={"确认" + action} okButtonProps={{ danger: disable }} className="user-dialog"
    closable={!busy} maskClosable={!busy} keyboard={!busy} cancelButtonProps={{ disabled: busy }}>
    <Form layout="vertical" form={form} initialValues={{ value: dept?.name }} disabled={busy}
      onFinish={({ value }) => save(() => position ? assignPosition(position.role, value)
        : disable ? disableDepartment(dept!.name) : saveDepartment(value.trim(), dept?.name))}>
      {position ? <>
        <Alert showIcon type="info" message="仅变更后续业务。在途责任未办结时无法更换人员。" />
        <Form.Item label="接任人员" name="value" rules={[{ required: true, message: "请选择接任人员" }]}>
          <Select showSearch optionFilterProp="label" placeholder="搜索姓名或工号" notFoundContent="请先在员工管理中授予对应角色"
            options={position.candidates.map(c => ({ value: c.id, label: [c.name, c.id, c.dept].join(" · "),
              disabled: c.id === position.current }))} />
        </Form.Item>
      </> : disable ? <Alert type="warning" showIcon message={"确认停用“" + dept?.name + "”？"}
        description="停用后无法再选用该部门，历史记录保留。请先调出全部员工。" /> :
        <Form.Item label="部门名称" name="value" rules={[{ required: true, whitespace: true, message: "请输入部门名称" }]}
          extra={dept && "同步更新该部门员工的当前档案，历史单据保持不变。"}>
          <Input maxLength={64} showCount />
        </Form.Item>}
      {error && <Alert type="error" showIcon message={error} />}
    </Form>
  </Modal>;
}

function PermissionTags({ data, codes }: { data: Organization; codes: string[] }) {
  return <Space size={[0, 6]} wrap>{codes.map(p => <Tag key={p} title={p}>{data.permissions[p]}</Tag>)}</Space>;
}

export function RoleDialog(props: Controls & { row: ManagedUser }) {
  const { row, close } = props;
  const { user } = useRole();
  const records = useRecords(getOrganization);
  const [code, select] = useState<string>();
  const selected = records.data?.matrix.find(r => r.code === code);
  const revoke = !!code && row.roles.includes(code);
  const { save, busy, error } = useChange(props);
  return <Modal open title="调整角色" className="user-dialog" onCancel={close} confirmLoading={busy}
    cancelButtonProps={{ disabled: busy }} keyboard={!busy} maskClosable={!busy} closable={!busy}
    okText={revoke ? "确认撤销" : "确认授予"} okButtonProps={{ danger: revoke, disabled: !selected }}
    onOk={() => selected && save(async () => {
      const result = await setRole(row.id, selected.code, !revoke);
      if (row.id === user.employee_id) window.location.reload();
      return result;
    })}>
    <p className="user-target">{row.name} · {row.id} · {row.dept}</p>
    {records.error ? <Retry error={records.error} reload={records.reload} /> : !records.data ? <Spin /> :
      <Form layout="vertical">
        <Alert type="info" showIcon message="多角色权限合并，变更立即生效。审批和付款仍需实际指派。" />
        <Form.Item label="已授予角色">
          {row.roles.length ? records.data.matrix.filter(r => row.roles.includes(r.code))
            .map(r => <Tag color="processing" key={r.code}>{r.name}</Tag>) : "暂无角色"}
        </Form.Item>
        <Form.Item label="选择角色" htmlFor="role-code">
          <Select id="role-code" value={code} onChange={select} placeholder="选择要授予或撤销的角色" disabled={busy}
            options={records.data.matrix.map(r => ({ value: r.code,
              label: (row.roles.includes(r.code) ? "撤销" : "授予") + r.name }))} />
        </Form.Item>
        {selected && <Form.Item label="对应权限"><PermissionTags data={records.data} codes={selected.permissions} /></Form.Item>}
        {error && <Alert type="error" showIcon message={error} />}
      </Form>}
  </Modal>;
}

export function OrganizationPanel({ section }: { section: string }) {
  const { data, error, reload } = useRecords(getOrganization);
  const [query, search] = useState("");
  const [dialog, open] = useState<Dialog>();
  if (error) return <Retry error={error} reload={reload} />;
  if (!data) return <div className="page-stack"><Spin /></div>;
  const departments = section === "部门管理";
  const roles = section === "角色与权限";
  const refresh = <Button icon={<ReloadOutlined />} aria-label="刷新" title="刷新" onClick={reload} />;
  return <div className="page-stack">
    <Card className="table-card users-card" title={departments ? "部门目录" : roles ? "内置角色权限矩阵" : "审批与付款人员"}
      extra={<Space>{refresh}{departments && <Button type="primary" icon={<PlusOutlined />}
        onClick={() => open({ action: "新建部门" })}>新建部门</Button>}</Space>}>
      {departments ? <>
        <div className="department-search"><Input allowClear prefix={<SearchOutlined />} aria-label="检索部门"
          placeholder="按部门名称检索" value={query} onChange={e => search(e.target.value)} /></div>
        <Table<Department> rowKey="name" scroll={{ x: 560 }}
          dataSource={data.departments.filter(d => d.name.toLowerCase().includes(query.trim().toLowerCase()))}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的部门" /> }}
          pagination={{ pageSize: 10, hideOnSinglePage: true }} columns={[
            { title: "部门名称", dataIndex: "name" }, { title: "员工人数", dataIndex: "count", width: 110 },
            { title: "状态", width: 110, render: (_, d) => <Tag color={d.enabled ? "success" : "default"}>
              {d.enabled ? "已启用" : "已停用"}</Tag> },
            { title: "操作", width: 160, render: (_, dept) => dept.enabled ? <Space size="large">
              <Button type="link" onClick={() => open({ action: "部门改名", dept })}>改名</Button>
              <Button type="link" danger onClick={() => open({ action: "停用部门", dept })}>停用</Button>
            </Space> : "—" },
          ]} />
      </> : roles ? <>
        <Alert type="info" showIcon message="在员工管理中点击“角色”授予或撤销权限。多角色权限合并，管理员默认仅管理系统。" />
        <Table rowKey="code" dataSource={data.matrix} pagination={false} columns={[
          { title: "内置角色", dataIndex: "name", width: 116 },
          { title: "授权范围", render: (_, role) => <PermissionTags data={data} codes={role.permissions} /> },
        ]} />
      </> : <>
        <Alert type="info" showIcon message="直属上级负责首审。在员工管理中点击“编辑”，可同时调岗和选择同部门复核人。"
          description="需终审的单据交由终审人处理。终审与付款岗位须由不同人员担任，不能兼任首审或保留普通员工角色。" />
        <Table<Position> rowKey="role" dataSource={data.positions} pagination={false} scroll={{ x: 520 }} columns={[
          { title: "岗位", width: 134, render: (_, p) => p.role === "总经理" ? "终审人" : "财务付款人" },
          { title: "当前指派", render: (_, p) => <Space wrap>{p.current ? p.name + " · " + p.current : "未设置"}
            {!p.candidates.some(c => c.id === p.current) && <Typography.Text type="danger">请重新指派</Typography.Text>}
          </Space> },
          { title: "操作", width: 135, render: (_, position) => <Button type="link" onClick={() => open({
            action: position.role === "总经理" ? "指派终审人" : "指派付款人", position,
          })}>更换人员</Button> },
        ]} />
      </>}
    </Card>
    {dialog && <OrganizationDialog {...dialog} close={() => open(undefined)} reload={reload} />}
  </div>;
}
