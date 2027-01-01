import {useEffect, useRef, useState} from "react";
import {QRCodeSVG} from "qrcode.react";
import type {RemoteConnectionStatus} from "../bridge-api";
import {Modal} from "./Modal";

const date = (value: string) => new Date(value).toLocaleString("zh-CN", {month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"});

export function RemoteConnectionModal({onClose}: {onClose: () => void}) {
  const [prepared, setPrepared] = useState(false);
  const [status, setStatus] = useState<RemoteConnectionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingProjects, setEditingProjects] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [copied, setCopied] = useState(false);
  const [issue, setIssue] = useState("");
  const [loadIssue, setLoadIssue] = useState("");
  const version = useRef(0);
  const actionPending = useRef(false);
  const api = window.copilotBridge;

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const current = version.current;
      try {
        if (actionPending.current) return;
        const next = await api.remoteStatus();
        if (!disposed && current === version.current) {
          setStatus(next);
          setLoadIssue("");
        }
      } catch {
        if (!disposed && current === version.current) setLoadIssue("无法读取连接状态，请稍后重试。");
      } finally {
        if (!disposed) timer = setTimeout(load, 1600);
      }
    }
    void load();
    return () => {disposed = true; clearTimeout(timer);};
  }, [api]);

  async function act(action: () => Promise<unknown>) {
    if (actionPending.current) return;
    version.current++;
    actionPending.current = true;
    setBusy(true);
    setIssue("");
    try {
      await action();
      setStatus(await api.remoteStatus());
      setConfirmDisable(false);
    } catch (error) {
      setIssue((error instanceof Error ? error.message : "操作失败，请重试。")
        .replace(/^Error invoking remote method '[^']+': Error: /, ""));
    } finally {
      version.current++;
      actionPending.current = false;
      setBusy(false);
    }
  }

  function prepare() {
    void act(async () => {
      await api.openRemoteConnection();
      setPrepared(true);
    });
  }

  useEffect(() => {
    prepare();
  }, []);

  const pairRequest = status?.requests[0];
  const hasAccess = status?.projects.some(project => project.enabled);
  const choosingProjects = status?.ready && !status.preview && status.projects.length > 0 && !hasAccess;
  return <Modal onClose={onClose} title="远程连接" className="remote-modal">
    {loadIssue && <p role="alert" className="remote-error">{loadIssue}</p>}
    {issue && <p role="alert" className="remote-error">{issue}</p>}
    {status?.error && <p role="alert" className="remote-error">{status.error}</p>}
    {!prepared && busy && <p role="status" className="remote-note">正在准备二维码…</p>}
    {!prepared && issue && <button className="remote-secondary" disabled={busy} onClick={prepare}>重试</button>}
    {prepared && status && <>
      <section aria-label="手机配对">
        {pairRequest ? <div className="remote-confirm">
          <strong>请确认手机上显示的配对码一致</strong>
          <small>{pairRequest.browserName} · {date(pairRequest.createdAt)}</small>
          <output>{pairRequest.comparison}</output>
          <small>授权有效期为 7 天，可随时撤销。</small>
          <div className="remote-actions">
            <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.approveRemotePair(pairRequest.id, false))}>拒绝</button>
            <button disabled={busy} onClick={() => void act(() => api.approveRemotePair(pairRequest.id, true))}>允许此浏览器</button>
          </div>
        </div> : !status.webReady ? <div className="remote-row">
          <small>{status.retryNeeded ? "暂时无法连接，请重试。"
            : choosingProjects ? "勾选要在手机上使用的项目，即可扫码。"
            : status.projectsError ? "项目读取失败，正在重试。"
            : status.ready && !status.projectsLoading && !status.preview && !status.projects.length
              ? "请先在 Codex 中打开一个本地项目。" : "正在准备二维码…"}</small>
          {status.retryNeeded && <button className="remote-secondary" disabled={busy}
            onClick={prepare}>重试连接</button>}
        </div> : status.pair ? <div className="remote-qr">
          <QRCodeSVG value={status.pair.url} size={168} marginSize={4} title="手机配对二维码" />
          <strong>用手机相机扫码连接</strong>
          <small>扫码后在这台电脑上确认 · {date(status.pair.expiresAt)} 前有效</small>
          <small>iPhone 可在 Safari 打开后点「分享 → 添加到主屏幕」，当作 App 使用。</small>
          <button type="button" className="remote-secondary" onClick={() => {
            void navigator.clipboard.writeText(status.pair!.url).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }).catch(() => {});
          }}>{copied ? "已复制配对链接" : "复制配对链接"}</button>
        </div> : <div className="remote-row">
          <small>{status.sessions.length ? "手机已授权，可直接打开原网页或桌面 Bridge 图标。" : "生成二维码后，用手机相机扫码。"}</small>
          <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.openRemoteConnection(true))}>
            {status.sessions.length ? "添加手机" : "重新生成二维码"}
          </button>
        </div>}
        {status.webState === "failed" && <p role="status" className="remote-note">远程服务连接失败，正在重试。</p>}
      </section>
      {status.ready && !status.preview && status.projects.length > 0 && <details className="remote-projects remote-manage"
          aria-label="允许远程控制的项目" open={choosingProjects || editingProjects}
          onToggle={event => setEditingProjects(event.currentTarget.open)}>
        <summary>允许远程控制的项目（{status.projects.filter(project => project.enabled).length}）</summary>
        <div className="remote-checklist">
          {status.projects.map(project => <label className="remote-project" key={project.id} title={project.path}>
            <input type="checkbox" checked={project.enabled} disabled={busy}
              onChange={event => {
                setEditingProjects(true);
                const enabled = event.currentTarget.checked;
                void act(() => api.setRemoteProjectEnabled(project.id, enabled));
              }} />
            <span>{project.name}</span>
          </label>)}
        </div>
      </details>}
      <details className="remote-manage">
        <summary>管理已授权的浏览器（{status.sessions.length}）</summary>
        {status.sessions.map(session => <div key={session.id} className="remote-row">
          <small>{session.browserName} · {date(session.expiresAt)} 到期</small>
          <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.revokeRemoteBrowser(session.id))}>撤销</button>
        </div>)}
        <button className="remote-secondary" disabled={busy} onClick={() => confirmDisable
          ? void act(async () => {await api.revokeRemoteBrowser(); onClose();})
          : setConfirmDisable(true)}>
          {confirmDisable ? "确认关闭并撤销所有授权" : "关闭远程连接"}
        </button>
      </details>
    </>}
  </Modal>;
}
