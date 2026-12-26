import {useEffect, useRef, useState} from "react";
import {QRCodeSVG} from "qrcode.react";
import type {RemoteConnectionStatus} from "../bridge-api";
import {Modal} from "./Modal";

const feishuStatus: Record<string, string> = {
  WAITING: "等待飞书扫码授权",
  CONNECTED: "机器人已连接",
  CONNECTING: "机器人连接中",
  DISCONNECTED: "机器人已绑定",
  UNBOUND: "尚未绑定机器人",
};
const date = (value: string) => new Date(value).toLocaleString("zh-CN", {month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"});

export function RemoteConnectionModal({onClose}: {onClose: () => void}) {
  const [channel, setChannel] = useState<"web" | "feishu" | null>(null);
  const [prepared, setPrepared] = useState(false);
  const [status, setStatus] = useState<RemoteConnectionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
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
      actionPending.current = false;
      setBusy(false);
    }
  }

  function open(next: "web" | "feishu", retry = false) {
    if (actionPending.current || (channel === next && !retry)) return;
    setChannel(next);
    setPrepared(false);
    void act(async () => {
      await api.openRemoteChannel(next);
      setPrepared(true);
    });
  }

  function qr(value: {url: string; expiresAt: string}, label: string) {
    return <div className="remote-qr">
      <QRCodeSVG value={value.url} size={150} marginSize={4} title={label} />
      <span>{label}</span>
      <small>{date(value.expiresAt)} 前有效</small>
    </div>;
  }

  const pairRequest = status?.requests[0];
  return <Modal onClose={onClose} title="远程连接" className="remote-modal">
    <div className="remote-tabs" aria-label="远程连接方式">
      <button type="button" aria-pressed={channel === "feishu"} data-authorized={Boolean(status?.feishu.bound)}
        title={status?.feishu.bound ? "飞书已授权" : undefined} disabled={busy} onClick={() => open("feishu")}>飞书</button>
      <button type="button" aria-pressed={channel === "web"} data-authorized={Boolean(status?.sessions.length)}
        title={status?.sessions.length ? "网页已授权" : undefined} disabled={busy} onClick={() => open("web")}>网页</button>
    </div>
    {!channel && <p className="remote-note">飞书和网页可同时连接。</p>}
    {loadIssue && <p role="alert" className="remote-error">{loadIssue}</p>}
    {issue && <p role="alert" className="remote-error">{issue}</p>}
    {status?.error && <p role="alert" className="remote-error">{status.error}</p>}
    {channel && !prepared && busy && <p role="status" className="remote-note">正在准备扫码…</p>}
    {channel && !prepared && issue && <button className="remote-secondary" disabled={busy} onClick={() => open(channel, true)}>重试</button>}
    {channel && prepared && status && <>
      {channel === "web" ? <section aria-label="网页连接">
        {pairRequest ? <div className="remote-confirm">
          <strong>核对手机上的配对码</strong>
          <small>{pairRequest.browserName} · {date(pairRequest.createdAt)}</small>
          <output>{pairRequest.comparison}</output>
          <div className="remote-actions">
            <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.approveRemotePair(pairRequest.id, false))}>拒绝</button>
            <button disabled={busy} onClick={() => void act(() => api.approveRemotePair(pairRequest.id, true))}>允许此浏览器</button>
          </div>
        </div> : status.pair ? qr(status.pair, "用手机相机扫码") : <div className="remote-row">
          <small>{status.sessions.length ? "手机浏览器已授权，有效期 7 天。" : "扫码后在这里确认，授权有效期 7 天。"}</small>
          <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.openRemoteChannel("web", true))}>
            {status.sessions.length ? "添加手机" : "重新生成二维码"}
          </button>
        </div>}
        <p className="remote-note">在同一浏览器分别扫码授权，即可在网页顶部切换同账号的电脑。</p>
        {status.webState === "failed" && <p role="status" className="remote-note">远程服务连接失败，正在重试。</p>}
      </section> : <section aria-label="飞书连接">
        {status.feishu.qr ? qr(status.feishu.qr, "使用飞书扫一扫") : <div className="remote-row">
          <small>{status.feishu.state === "CONNECTED" ? "机器人已连接，发送「项目」可打开项目列表。"
            : status.feishu.state === "WAITING" ? "正在获取飞书二维码…" : feishuStatus[status.feishu.state]}</small>
          {!status.feishu.bound && status.feishu.state !== "WAITING" && <button className="remote-secondary"
            disabled={busy} onClick={() => void act(() => api.openRemoteChannel("feishu"))}>重试扫码</button>}
        </div>}
        {status.feishu.error && <p role="alert" className="remote-error">{status.feishu.error}</p>}
      </section>}
      {(channel === "web" || status.feishu.qr || status.feishu.bound) && <section className="remote-projects" aria-label="允许远程控制的项目">
        <strong>允许远程控制的项目</strong>
        <p className="remote-note">项目同步自当前 ChatGPT。勾选后可在网页和飞书使用，取消勾选即收回权限。</p>
        {status.profilePath && <p className="remote-note" style={{overflowWrap: "anywhere"}}>
          {status.preview ? "本地预览" : "当前 Codex 目录"} · {status.profilePath}
        </p>}
        {!status.ready && <>
          <p role="status" className="remote-note">{status.connectionIssue || "正在连接 ChatGPT…"} 连接后可更改授权。</p>
          <button type="button" className="remote-secondary" disabled={busy} onClick={() => {
            if (window.confirm("请先保存工作。现在重启 ChatGPT 以连接 Codex 吗？")) void act(() => api.restartChatGpt());
          }}>重启并连接 ChatGPT</button>
        </>}
        {status.projects.length ? <div className="remote-checklist">
          {status.projects.map(project => <label className="remote-project" key={project.id} title={project.path}>
            <input type="checkbox" checked={project.enabled} disabled={busy || status.preview}
              onChange={event => {
                const enabled = event.currentTarget.checked;
                void act(() => api.setRemoteProjectEnabled(project.id, enabled));
              }} />
            <span>{project.name}</span>
          </label>)}
        </div> : (status.ready || status.projectsError) && <p role="status" className="remote-note">
          {status.projectsError ? "暂时无法同步 ChatGPT 项目，正在重试。"
            : status.projectsLoading ? "正在同步 ChatGPT 项目…" : "当前 ChatGPT 没有可远程使用的本地项目。"}
        </p>}
      </section>}
      {channel === "web" && <details className="remote-manage">
        <summary>管理网页授权</summary>
        {status.sessions.map(session => <div key={session.id} className="remote-row">
          <small>{session.browserName} · {date(session.expiresAt)} 到期</small>
          <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.revokeRemoteBrowser(session.id))}>撤销</button>
        </div>)}
        <button className="remote-secondary" disabled={busy} onClick={() => confirmDisable
          ? void act(async () => {await api.revokeRemoteBrowser(); setChannel(null); setPrepared(false);})
          : setConfirmDisable(true)}>
          {confirmDisable ? "确认关闭并撤销所有授权" : "关闭网页远程"}
        </button>
      </details>}
      {channel === "feishu" && status.feishu.bound && <details className="remote-manage">
        <summary>管理飞书机器人</summary>
        <div className="remote-actions">
          <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.reconnectRemoteFeishu())}>重新连接</button>
          <button className="remote-secondary" disabled={busy} onClick={() => void act(() => api.unlinkRemoteFeishu())}>解绑飞书</button>
        </div>
      </details>}
    </>}
  </Modal>;
}
