// 事前申请（报销端）—— 创建差旅申请并查看实时预算
import { PlusOutlined } from "@ant-design/icons";
import { Alert, App as AntApp, Button, Card, DatePicker, Form, Input, InputNumber, List } from "antd";
import dayjs, { type Dayjs } from "dayjs";
import { useCallback, useState } from "react";
import { createAdvance, listAdvances } from "../api/client";
import { Money, remainingAmount } from "../components/Money";
import { StatusTag } from "../components/StatusTag";
import { useRecords } from "../components/useRecords";
import { useRole } from "../context/RoleContext";

/** 差旅申请由当前登录员工创建，列表沿用本人筛选。 */
export function AdvancePage() {
  const { user } = useRole();
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => listAdvances(undefined, user.employee_id), [user.employee_id]);
  const { data, loading, error, reload } = useRecords(load);

  const handleCreate = async (values: {
    start_date: Dayjs;
    end_date: Dayjs;
    estimated_amount: number;
    purpose: string;
  }) => {
    setCreating(true);
    try {
      await createAdvance({
        direction: "travel",
        start_date: values.start_date.format("YYYY-MM-DD"),
        end_date: values.end_date.format("YYYY-MM-DD"),
        estimated_amount: values.estimated_amount,
        purpose: values.purpose,
      });
      message.success("事前申请已创建");
      form.resetFields();
      reload();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="page-stack">
      <Card title="新建出差申请">
        <Form form={form} layout="vertical" onFinish={handleCreate} initialValues={{ estimated_amount: 2000 }}>
          <div className="advance-fields">
            <Form.Item label="出差开始日期" name="start_date" rules={[{ required: true, message: "请选择开始日期" }]}>
              <DatePicker placeholder="选择开始日期" disabledDate={(d) => d.isBefore(dayjs(), "day")} />
            </Form.Item>
            <Form.Item label="出差结束日期" name="end_date" rules={[{ required: true, message: "请选择结束日期" }]}>
              <DatePicker placeholder="选择结束日期" />
            </Form.Item>
            <Form.Item label="预估金额（元）" name="estimated_amount" rules={[{ required: true, message: "请填写预估金额" }]}>
              <InputNumber prefix="¥" min={0} precision={2} />
            </Form.Item>
          </div>
          <Form.Item label="出差事由" name="purpose" rules={[{ required: true, message: "请填写事由" }]}>
            <Input placeholder="如：上海客户拜访" />
          </Form.Item>
          <div className="form-actions">
            <Button type="primary" icon={<PlusOutlined />} htmlType="submit" loading={creating}>创建申请</Button>
          </div>
        </Form>
      </Card>

      <Card title="我的事前申请" className="advance-list">
        {error ? <Alert type="error" showIcon message={error} action={<Button onClick={reload}>重试</Button>} /> : (
          <List
            loading={loading}
            dataSource={data?.filter((a) => a.employee_id === user.employee_id)}
            locale={{ emptyText: "暂无事前申请" }}
            renderItem={(a) => (
              <List.Item>
                <div className="advance-record">
                  <div>
                    <strong>{a.app_id}</strong> <StatusTag status={a.status} />
                    <div>{a.purpose}</div>
                    <span className="muted">{a.start_date} 至 {a.end_date} · 有效期至 {a.valid_until}</span>
                  </div>
                  <div className="budget">
                    <div>预估金额<Money value={a.estimated_amount} /></div>
                    <div>已占用<Money value={a.reserved_amount ?? 0} /></div>
                    <div>可用余额<Money value={remainingAmount(a)} balance /></div>
                  </div>
                </div>
              </List.Item>
            )}
          />
        )}
      </Card>
    </div>
  );
}
