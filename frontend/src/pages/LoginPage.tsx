import { ArrowRightOutlined, LockOutlined, UserOutlined } from "@ant-design/icons";
import { Alert, Button, Form, Input } from "antd";
import { Brand } from "../components/Brand";
import { useEffect, useState } from "react";
import { login } from "../api/client";
import type { SessionInfo } from "../api/types";

interface LoginProps {
  expired: boolean;
  notice: string;
  onLogin: (user: SessionInfo) => void;
}

/** 预置账号登录。凭据只用于本次请求，失败时保留账号并清空口令。 */
export function LoginPage({ expired, notice, onLogin }: LoginProps) {
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // 作用：等表单完成重绘并解除禁用后再聚焦，避免异步登录失败时焦点落回页面。
  useEffect(() => {
    if (error && !busy) form.focusField("password");
  }, [busy, error, form]);

  async function submit({ username, password }: { username: string; password: string }) {
    setBusy(true);
    setError("");
    try {
      onLogin(await login(username.trim(), password));
    } catch (e) {
      form.resetFields(["password"]);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login flow">
      <section className="login-brand">
        <Brand />
        <div className="login-intro">
          <h1>企业智能财务报销系统</h1>
          <p>从出差申请到付款确认，随时跟踪每一笔报销。</p>
          <img src={new URL("../invoice.svg", import.meta.url).href} alt="" />
        </div>
      </section>
      <section className="login-form">
        <h2>账号登录</h2>
        <p>请使用企业工号和密码登录</p>
        {notice && !error && <Alert type="success" showIcon style={{ marginBottom: 16 }} message={notice} />}
        {(error || expired) && (
          <Alert type={error ? "error" : "warning"} showIcon style={{ marginBottom: 16 }}
            message={error || "登录已失效，请重新登录"} />
        )}
        <Form layout="vertical" form={form} onFinish={submit} disabled={busy} size="large" requiredMark={false}>
          <Form.Item name="username" label="工号" rules={[{ required: true, whitespace: true, message: "请输入工号" }]}>
            <Input prefix={<UserOutlined />} autoComplete="username" placeholder="请输入工号" autoFocus />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: "请输入密码" }]}>
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" placeholder="请输入密码" />
          </Form.Item>
          <Button block type="primary" htmlType="submit" loading={busy} icon={<ArrowRightOutlined />} iconPosition="end">登录</Button>
        </Form>
      </section>
    </main>
  );
}
