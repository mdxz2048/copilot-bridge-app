import { useEffect, useState } from "react";
import type { IosBetaStatus } from "../bridge-api";

export function IosBetaPanel() {
  const api = window.copilotBridge.iosBeta!;
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<IosBetaStatus>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [nearby, setNearby] = useState<string[]>([]);
  const [nodes, setNodes] = useState<Record<string, string>>({});
  const disabled = pending || status?.busy;
  useEffect(() => {
    if (!open) return;
    let active = true;
    const refresh = () =>
      api
        .status()
        .then((value) => {
          if (active) setStatus(value);
        })
        .catch(() => {
          if (active) setError("无法读取内测状态。");
        });
    void api
      .nearby()
      .then((names) => {
        if (active) setNearby(names);
      })
      .catch(() => {});
    void refresh();
    const timer = setInterval(refresh, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [open, api]);
  async function run(kind: string, id?: string) {
    setPending(true);
    setError("");
    try {
      setStatus(await api.perform({ kind, id, node: kind === "pair" && id ? nodes[id]?.trim() : undefined }));
    } catch {
      setError("操作未完成，请检查设备连接并刷新状态。");
    } finally {
      setPending(false);
    }
  }
  return (
    <details className="remote-manage ios-beta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>iOS 内测 · 安装与更新</summary>
      <p className="remote-note">
        用 USB 连接一台 iPhone，解锁并点击信任。申请会提交设备 UDID，已获授权时将直接安装。
      </p>
      <div className="remote-actions">
        <button className="remote-secondary" disabled={disabled} onClick={() => run("scan")}>
          检测 USB
        </button>
        <button disabled={disabled} onClick={() => run("apply")}>
          申请并安装
        </button>
      </div>
      <p role="status" className="remote-note">
        {error || status?.message}
      </p>
      <datalist id="ios-nearby">
        {nearby.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      {status?.phones.map((phone) => (
        <section key={phone.id} className="remote-projects">
          <div className="remote-row">
            <div>
              <strong>
                {phone.model} · {phone.suffix}
              </strong>
              <small>
                iOS {phone.os} · {phone.version ? "上次安装 " + phone.version : "等待安装"}
              </small>
              {phone.expiresAt && <small>描述文件到期 {new Date(phone.expiresAt).toLocaleString()}</small>}
            </div>
            <button className="remote-secondary" disabled={disabled} onClick={() => run("check", phone.id)}>
              检查版本
            </button>
          </div>
          <div className="remote-actions">
            <button disabled={disabled} onClick={() => run("usb", phone.id)}>
              USB 安装
            </button>
            {phone.paired && (
              <button disabled={disabled} onClick={() => run("wireless", phone.id)}>
                无线更新
              </button>
            )}
          </div>
          {phone.paired ? (
            <div className="remote-row">
              <label>
                <input
                  type="checkbox"
                  checked={phone.auto}
                  disabled={disabled}
                  onChange={() => run("auto", phone.id)}
                />{" "}
                自动无线更新
              </label>
              <button
                className="remote-secondary"
                disabled={disabled}
                onClick={() => run("forget", phone.id)}
              >
                解除配对
              </button>
            </div>
          ) : phone.version && parseInt(phone.os) >= 27 ? (
            <>
              <p className="remote-note">
                两端连接 Tailscale 和同一 Wi-Fi。请确认输入的是这台 iPhone
                的节点名，在手机开发者模式中授权本机安装应用。
              </p>
              <div className="remote-row">
                <input
                  list="ios-nearby"
                  placeholder="选择或输入节点名"
                  aria-label="Tailscale 节点名"
                  disabled={disabled}
                  value={nodes[phone.id] ?? ""}
                  onChange={(e) => setNodes({ ...nodes, [phone.id]: e.target.value })}
                />
                <button disabled={disabled || !nodes[phone.id]?.trim()} onClick={() => run("pair", phone.id)}>
                  无线配对
                </button>
              </div>
            </>
          ) : (
            <p className="remote-note">完成 USB 首装后，iOS 27 及以上可设置无线更新。</p>
          )}
        </section>
      ))}
    </details>
  );
}
