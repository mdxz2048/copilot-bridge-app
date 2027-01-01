import { useEffect, useRef, useState } from "react";
import type { IosBetaStatus } from "../bridge-api";

export function IosBetaPanel() {
  const api = window.copilotBridge.iosBeta!;
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<IosBetaStatus>();
  const [pending, setPending] = useState("");
  const revision = useRef(0);
  const [error, setError] = useState("");
  const disabled = !!pending || status?.busy;
  useEffect(() => {
    if (!open) return;
    let active = true;
    const refresh = () => {
      const current = revision.current;
      return api
        .status()
        .then((value) => {
          if (active && current === revision.current) setStatus(value);
        })
        .catch(() => {
          if (active) setError("无法读取内测状态。");
        });
    };
    let scanning = false;
    const discover = async () => {
      if (scanning) return;
      scanning = true;
      try {
        await api.nearby();
        if (active) await refresh();
      } catch {
      } finally {
        scanning = false;
      }
    };
    void discover();
    const discovery = setInterval(discover, 20000);
    void refresh();
    const timer = setInterval(refresh, 1000);
    return () => {
      active = false;
      clearInterval(timer);
      clearInterval(discovery);
    };
  }, [open, api]);
  async function run(kind: string, id?: string) {
    revision.current++;
    setPending(kind);
    setError("");
    try {
      setStatus(
        await api.perform({ kind, id, token: kind === "apply" ? status?.detected?.token : undefined }),
      );
    } catch {
      setError("操作未完成，请检查设备连接并刷新状态。");
    } finally {
      revision.current++;
      setPending("");
    }
  }
  return (
    <details className="remote-manage ios-beta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>iOS 内测 · 安装与更新</summary>
      <p className="remote-note">
        首次安装请用 USB 连接一台 iPhone，解锁并点「信任」。
      </p>
      <div className="remote-actions">
        {!status?.detected && (
          <button className="remote-secondary" disabled={disabled} onClick={() => run("scan")}>
            {pending === "scan" ? "检测中…" : "检测 USB 与驱动"}
          </button>
        )}
        {status?.detected && (
          <button disabled={disabled} onClick={() => run("apply")}>
            申请安装 · {status.detected.suffix}
          </button>
        )}
      </div>
      {status?.detected && (
        <p className="remote-note">{status.detected.model} · iOS {status.detected.os} · USB</p>
      )}
      {status?.environment && <p className="remote-note">{status.environment}</p>}
      {pending ? (
        <p role="status" className="remote-note">
          {(status?.busy && status.message) || (pending === "scan" ? "正在检测 USB…" : "正在处理…")}
        </p>
      ) : error || status?.failure ? (
        <p role="alert" className="remote-error">
          {error || (
            <>
              操作失败 · {status?.failure} · {new Date(status!.finishedAt).toLocaleTimeString()}
              <br />
              {status?.message}
            </>
          )}
        </p>
      ) : (
        <p role="status" className="remote-note">
          {status?.finishedAt ? new Date(status.finishedAt).toLocaleTimeString() + " · " : ""}
          {status?.message}
        </p>
      )}
      {status?.phones.map((phone) => {
        const remaining = phone.expiresAt ? Date.parse(phone.expiresAt) - Date.now() : undefined;
        const waiting = phone.state === "pending" || phone.state === "signing";
        return (
          <section key={phone.id} className="remote-projects">
            <div className="remote-row">
              <div>
                <strong>{phone.model} · {phone.suffix}</strong>
                <small>
                  iOS {phone.os} · {phone.connection === "USB"
                    ? "USB"
                    : phone.wifiReady
                      ? "Wi-Fi"
                      : phone.connection === "Network"
                        ? "正在验证 Wi-Fi"
                        : "未连接"}
                </small>
                <small>当前版本　{phone.version || "—"}</small>
                <small>最新版本　{phone.latestVersion || "—"}</small>
                <small>签名有效期　{remaining === undefined
                  ? "—"
                  : remaining <= 0
                    ? "已过期"
                    : "剩余 " + Math.ceil(remaining / 86_400_000) + " 天"}</small>
              </div>
            </div>
            <div className="remote-actions">
              {phone.state === "revoked" ? (
                <span>授权已停用</span>
              ) : waiting ? (
                <span>
                  {phone.state === "pending" ? "等待审批" : "等待签名"}
                  {phone.awaitingInstall && " · USB 连接时自动安装"}
                </span>
              ) : (
                <button disabled={disabled} onClick={() => run("update", phone.id)}>
                  {phone.canAuto ? "立即更新" : "安装"}
                </button>
              )}
            </div>
            {phone.canAuto && phone.state !== "revoked" && (
              <div className="remote-row">
                <label>
                  <input
                    type="checkbox"
                    checked={phone.auto}
                    disabled={disabled}
                    onChange={() => run("auto", phone.id)}
                  />{" "}
                  自动更新及续签
                </label>
              </div>
            )}
            {phone.canAuto && !phone.wifiReady && phone.connection === "USB" && (
              <p className="remote-note">
                在「Apple 设备 → iPhone → 通用」开启 Wi-Fi 同步并应用。随后拔线，保持同一 Wi-Fi，Bridge 会验证连接。
              </p>
            )}
            {phone.canAuto && !phone.connection && (
              <p className="remote-note">连接同一 Wi-Fi，或插入 USB 更新。</p>
            )}
          </section>
        );
      })}
    </details>
  );
}
