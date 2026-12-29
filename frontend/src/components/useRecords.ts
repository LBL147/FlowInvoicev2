import { useEffect, useState } from "react";

/** 列表首次加载、手动刷新和轮询。加载函数用 useCallback 绑定当前用户，切换时丢弃旧响应。 */
export function useRecords<T>(load: () => Promise<T>, poll = false) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    let timer: number;
    async function refresh() {
      try {
        const result = await load();
        if (active) {
          setData(result);
          setError("");
        }
      } catch (e) {
        // 业务：区分接口失败与空列表，拒绝访问时不再展示上一次查询的记录。
        if (active) {
          setData(undefined);
          setError((e as Error).message);
        }
      } finally {
        // 作用：上次请求完成后再计时，避免慢请求倒序覆盖或卸载后继续查询。
        if (active && poll) timer = window.setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [load, poll, revision]);

  function reload() {
    // 作用：重试立即退出错误态，恢复加载提示，正常轮询保留已有表格。
    setError("");
    setRevision((n) => n + 1);
  }
  return { data, error, loading: !error && data === undefined, reload };
}
