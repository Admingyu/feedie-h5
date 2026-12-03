import { useEffect } from "react";

/** 前台 H5 上报匿名或登录活跃情况；同源标签页共享浏览器身份。 */
export function useDevicePresence(enabled: boolean, userId: string | undefined) {
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let running = false;
    let lastReported = 0;

    /** 只在页面可见、联网且间隔足够时上报，登录状态变化会立即重新登记。 */
    async function report() {
      if (stopped || running || !navigator.onLine || document.hidden || Date.now() - lastReported < 120000) return;
      running = true;
      // 首次进入时多个标签页可能尚无 Cookie；同源锁让它们依次完成登记。
      const send = async () => {
        if (stopped) return;
        const response = await fetch("/api/device/presence", { method: "POST", credentials: "same-origin" });
        if (response.ok || response.status === 403) lastReported = Date.now();
      };
      try {
        if (navigator.locks) await navigator.locks.request("feedie.device-presence", send);
        else await send();
      } catch {
        // 上报失败不干扰本地喂养记录；下次回到页面、联网或定时周期会重试。
      } finally {
        running = false;
      }
    }

    void report();
    const interval = window.setInterval(report, 600000);
    window.addEventListener("online", report);
    document.addEventListener("visibilitychange", report);
    return () => {
      stopped = true;
      clearInterval(interval);
      window.removeEventListener("online", report);
      document.removeEventListener("visibilitychange", report);
    };
  }, [enabled, userId]);
}
