import { App as AntApp, Button, Result, Spin } from "antd";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, bindSession, clearSession, getMe, logout } from "../api/client";
import type { SessionInfo } from "../api/types";
import { LoginPage } from "../pages/LoginPage";

interface RoleContextValue {
  user: SessionInfo;
  can: (permission: string) => boolean;
  signOut: () => Promise<void>;
  sessionEnded: (notice: string) => void;
}

const RoleContext = createContext<RoleContextValue | null>(null);

/** 启动先恢复服务端身份。会话结束时卸载整个业务树，销毁表单、详情、提示和轮询。 */
export function RoleProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionInfo | null>(null);
  const tabs = useRef<BroadcastChannel | null>(null);
  const [loading, setLoading] = useState(true);
  const [expired, setExpired] = useState(false);
  const [notice, setNotice] = useState("");
  const [failed, setFailed] = useState(false);

  function reset(isExpired: boolean) {
    history.replaceState(null, "");
    clearSession();
    setUser(null);
    setExpired(isExpired);
  }

  function restore(info: SessionInfo) {
    setNotice("");
    bindSession(info, () => reset(true));
    setUser(info);
  }

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    // 作用：忽略 StrictMode 重挂载前的响应，网络故障允许重试身份恢复。
    getMe(controller.signal)
      .then((info) => {
        if (!controller.signal.aborted) restore(info);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setFailed(!(error instanceof ApiError && error.status === 401));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loading]);

  useEffect(() => {
    if (!user) return;
    // 业务：固定期限不续期。没有请求的页面也应在到期时返回登录。
    const timer = window.setTimeout(() => reset(true), Math.max(0, user.expires_at * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [user]);

  useEffect(() => {
    if (!user) return;
    // 业务：每次请求已由服务端实时鉴权。可见页面同步菜单和档案，撤权后同时卸载旧详情。
    const controller = new AbortController();
    let pending = false;
    async function sync() {
      if (!user || pending || document.hidden) return;
      pending = true;
      try {
        const next = await getMe(controller.signal);
        if (controller.signal.aborted) return;
        if (next.employee_id !== user.employee_id || next.csrf_token !== user.csrf_token) {
          window.location.reload();
        } else if (next.name !== user.name || next.dept !== user.dept ||
          next.roles.join() !== user.roles.join() || next.permissions.join() !== user.permissions.join()) {
          restore(next);
        }
      } catch {
        // 网络短暂中断保留表单，401 由统一请求层结束会话。
      } finally {
        pending = false;
      }
    }
    const timer = window.setInterval(sync, 5000);
    document.addEventListener("visibilitychange", sync);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [user]);

  useEffect(() => {
    // 作用：同源标签共享 Cookie，换人时只广播变更事件，其他页面重新取 me。
    const channel = new BroadcastChannel("flowinvoice-session");
    tabs.current = channel;
    channel.onmessage = () => window.location.reload();
    return () => {
      channel.close();
      clearSession();
    };
  }, []);

  function notifyTabs() {
    tabs.current?.postMessage("changed");
  }

  async function signOut() {
    await logout();
    sessionEnded("");
  }

  // 业务：改密已在服务端注销全部设备，无需再请求退出。
  function sessionEnded(reason: string) {
    setNotice(reason);
    reset(false);
    notifyTabs();
  }

  if (loading) return <Spin fullscreen tip="正在确认登录状态" />;
  if (failed) {
    return <Result status="warning" title="暂时无法确认登录状态"
      extra={<Button onClick={() => { setFailed(false); setLoading(true); }}>重试</Button>} />;
  }
  if (!user) {
    return <LoginPage expired={expired} notice={notice} onLogin={(info) => { restore(info); notifyTabs(); }} />;
  }
  return (
    <RoleContext.Provider value={{ user, can: (permission) => user.permissions.includes(permission), signOut, sessionEnded }}>
      <AntApp key={user.permissions.join()}>{children}</AntApp>
    </RoleContext.Provider>
  );
}

export function useRole(): RoleContextValue {
  const ctx = useContext(RoleContext);
  if (!ctx) throw new Error("useRole 必须在登录后的业务页面内使用");
  return ctx;
}
