// 前端入口：挂载 React 应用 + AntD 中文语言包
import { ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { theme } from "./theme";
import "./styles.css";

dayjs.locale("zh-cn");

// 作用：同时关闭组件的动画生命周期，避免零时长弹窗停在过渡态，影响还焦。
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
function subscribeMotion(update: () => void) {
  reducedMotion.addEventListener("change", update);
  return () => reducedMotion.removeEventListener("change", update);
}

function Root() {
  const reduce = React.useSyncExternalStore(subscribeMotion, () => reducedMotion.matches);
  const current = reduce ? { ...theme, token: { ...theme.token, motion: false } } : theme;
  return (
    <ConfigProvider locale={zhCN} theme={current} button={{ autoInsertSpace: false }} modal={{ centered: true }}>
      <App />
    </ConfigProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
