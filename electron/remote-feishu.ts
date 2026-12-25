import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {createLarkChannel, Domain, LoggerLevel, registerApp, type LarkChannel, type NormalizedMessage} from "@larksuiteoapi/node-sdk";
import {z} from "zod";
import type {WindowsCredentialManager} from "./cloud/token-store.js";
import type {RemoteLaunchStatus, RemoteOperation, RemoteProject} from "./remote-codex.js";

const bindingSchema = z.object({appId: z.string().min(1), secret: z.string().min(1),
  owner: z.string().startsWith("ou_"), brand: z.enum(["feishu", "lark"])});
type Binding = z.infer<typeof bindingSchema>;
type Run = (command: RemoteOperation, permitted: () => boolean) => Promise<unknown>;
type Selection = {projectId: string; threadId?: string};
type Button = {title: string; projectId?: string; threadId?: string; kind: string};
type Reply = {messages: {id: string; role: string; text: string}[]; running: boolean; status?: string};
const text = (content: string) => ({tag: "plain_text", content});

function card(title: string, body: string, buttons: Button[] = []) {
  return {
    header: {template: "green", title: text(title.slice(0, 100))},
    elements: [
      {tag: "div", text: text(body.slice(0, 4500))},
      ...buttons.map(({title: label, ...value}) => ({tag: "action", actions: [
        {tag: "button", text: text(label.slice(0, 65)), type: "default", value},
      ]})),
    ],
  };
}

const actionSchema = z.object({kind: z.enum(["projects", "project", "thread", "new", "stop", "launch"]),
  projectId: z.uuid().optional(), threadId: z.uuid().optional()});

export class RemoteFeishu {
  private account = "";
  private binding: Binding | null = null;
  private loading: Promise<void> = Promise.resolve();
  private saving: Promise<void> = Promise.resolve();
  private channel: LarkChannel | null = null;
  private registration: AbortController | null = null;
  private generation = 0;
  private qr: {url: string; expiresAt: string} | null = null;
  private error = "";
  private selection: Selection | null = null;
  private chatId = "";
  private readonly messagesSeen = new Map<string, number>();

  private readonly vault: WindowsCredentialManager;
  private readonly projects: () => RemoteProject[];
  private readonly run: Run;
  private readonly signedIn: () => string | null;
  private readonly launchStatus: () => RemoteLaunchStatus;

  constructor(vault: WindowsCredentialManager, projects: () => RemoteProject[], run: Run, signedIn: () => string | null,
    launchStatus: () => RemoteLaunchStatus) {
    this.vault = vault;
    this.projects = projects;
    this.run = run;
    this.signedIn = signedIn;
    this.launchStatus = launchStatus;
  }

  private get target() {return "CopilotBridge.RemoteFeishu." + this.account;}

  get status() {
    return {state: this.registration ? "WAITING" : this.channel?.getConnectionStatus()?.state === "connected" ? "CONNECTED"
      : this.channel && !this.error ? "CONNECTING" : this.binding ? "DISCONNECTED" : "UNBOUND",
      qr: this.qr, error: this.error, bound: Boolean(this.binding)};
  }

  setAccount(account: string) {
    if (this.account === account) return;
    this.clear();
    this.account = account;
    this.binding = null;
    if (!account) {
      this.loading = Promise.resolve();
      return;
    }
    const generation = this.generation;
    this.loading = this.vault.read(this.target).then(raw => {
      if (generation !== this.generation) return;
      if (raw) {
        this.binding = bindingSchema.parse(JSON.parse(raw));
        this.connect();
      }
    }).catch(() => {
      if (generation !== this.generation) return;
      this.error = "无法读取飞书授权。";
    });
  }

  async begin() {
    const account = this.account;
    await this.loading;
    if (!account || this.account !== account || this.signedIn() !== account)
      throw Error("登录状态已变化，请重新打开远程连接。");
    if (this.registration || this.binding) return;
    this.clear();
    this.error = "";
    const controller = new AbortController();
    const generation = this.generation;
    const target = this.target;
    this.registration = controller;
    let stage: "qr" | "approval" | "binding" | "save" = "qr";
    void registerApp({
      createOnly: true, source: "copilot-bridge",
      signal: controller.signal,
      appPreset: {name: "Bridge", desc: "连接你的 Copilot Bridge 项目"},
      addons: {
        preset: false, scopes: {tenant: ["im:message", "im:message:send_as_bot", "im:message:p2p_msg:readonly", "im:message:update"]},
        events: {items: {tenant: ["im.message.receive_v1"]}}, callbacks: {items: ["card.action.trigger"]},
      },
      onQRCodeReady: info => {
        if (generation !== this.generation) return;
        const url = new URL(info.url);
        if (url.protocol !== "https:" || !["open.feishu.cn", "open.larksuite.com"].includes(url.hostname))
          throw Error("飞书返回了未知的授权地址。");
        this.qr = {url: url.toString(), expiresAt: new Date(Date.now() + info.expireIn * 1000).toISOString()};
        stage = "approval";
      },
    }).then(async response => {
      if (generation !== this.generation) return;
      stage = "binding";
      const binding = bindingSchema.parse({appId: response.client_id, secret: response.client_secret,
        owner: response.user_info?.open_id, brand: response.user_info?.tenant_brand ?? "feishu"});
      stage = "save";
      const saving = this.vault.write(target, JSON.stringify(binding));
      this.saving = saving.catch(() => {});
      await saving;
      if (generation !== this.generation) return;
      this.binding = binding;
      this.registration = null;
      this.qr = null;
      this.connect(true);
    }).catch((error: unknown) => {
      if (generation !== this.generation) return;
      this.qr = null;
      this.registration = null;
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      this.error = code === "expired_token" ? "飞书二维码已过期，请重新扫码。"
        : code === "access_denied" ? "飞书拒绝了授权，请在飞书确认授权，或向管理员确认应用创建权限。"
        : stage === "qr" ? "无法获取飞书二维码，请检查电脑能否连接飞书后重试。"
        : stage === "binding" ? "飞书未返回完整的机器人授权信息，请重新扫码。"
        : stage === "save" ? "机器人已授权，但 Windows 无法保存凭据，请重试。"
        : "与飞书的授权连接中断，请重新扫码。";
    });
  }

  reconnect() {
    if (!this.binding) throw Error("请先扫码绑定飞书机器人。");
    this.clear();
    this.connect();
  }

  async unlink() {
    const account = this.account;
    const target = this.target;
    this.clear();
    this.binding = null;
    await this.saving;
    if (account) await this.vault.delete(target);
  }

  private clear() {
    this.generation++;
    this.registration?.abort();
    this.registration = null;
    this.qr = null;
    this.error = "";
    void this.channel?.disconnect().catch(() => {});
    this.channel = null;
    this.selection = null;
    this.chatId = "";
    this.messagesSeen.clear();
  }

  private connect(welcome = false) {
    const binding = this.binding;
    if (!binding || this.signedIn() !== this.account) return;
    const generation = this.generation;
    const channel = createLarkChannel({appId: binding.appId, appSecret: binding.secret,
      domain: binding.brand === "lark" ? Domain.Lark : Domain.Feishu,
      loggerLevel: LoggerLevel.fatal, handshakeTimeoutMs: 6000,
      policy: {dmMode: "allowlist", dmAllowlist: [binding.owner], groupAllowlist: []}});
    this.channel = channel;
    channel.on("message", message => {
      if (!this.active(channel) || message.senderId !== binding.owner || message.chatType !== "p2p") return;
      this.chatId = message.chatId;
      void this.handleMessage(channel, message).catch(() => {});
    });
    channel.on("cardAction", event => {
      if (!this.active(channel) || event.operator.openId !== binding.owner || event.chatId !== this.chatId) return;
      const action = actionSchema.safeParse(event.action.value);
      if (action.success) void this.handleAction(channel, event.chatId, action.data).catch(() => {});
    });
    void channel.connect().then(async () => {
      if (generation !== this.generation) {
        await channel.disconnect();
        return;
      }
      this.error = "";
      if (welcome) await channel.send(binding.owner, {text: "Copilot Bridge 已连接。发送「项目」查看已开放的项目。"});
    }).catch(() => {
      if (generation === this.generation) this.error = "飞书连接尚未就绪，请检查应用权限或重新连接。";
    });
  }

  private active(channel: LarkChannel) {
    return this.channel === channel && this.signedIn() === this.account;
  }

  private execute(channel: LarkChannel, command: RemoteOperation) {
    return this.run(command, () => this.active(channel));
  }

  private async send(channel: LarkChannel, chatId: string, value: object) {
    if (!this.active(channel)) throw Error("飞书连接已关闭。");
    return channel.send(chatId, {card: value});
  }

  private async showProjects(channel: LarkChannel, chatId: string) {
    const launch = this.launchStatus();
    if (launch) {
      const refresh = {title: "刷新项目", kind: "projects"};
      const button = {title: "远程启动 ChatGPT 客户端", kind: "launch"};
      const body = launch === "starting" ? "正在启动 ChatGPT，稍后刷新项目。"
        : launch === "failed" ? "ChatGPT 尚未连接，请重试或查看电脑。" : "电脑上的 ChatGPT 尚未连接。";
      return await this.send(channel, chatId, card("远程连接", body, launch === "starting" ? [refresh] : [button, refresh]));
    }
    const projects = this.projects();
    await this.send(channel, chatId, card("项目", projects.length ? "选择一个项目" : "请在电脑上开放要使用的项目。",
      projects.slice(0, 20).map(project => ({title: project.name, kind: "project", projectId: project.id}))));
  }

  private async handleAction(channel: LarkChannel, chatId: string, action: z.infer<typeof actionSchema>) {
    try {
      if (action.kind === "launch") {
        await this.execute(channel, {id: randomUUID(), kind: "launch"});
        return await this.showProjects(channel, chatId);
      }
      if (action.kind === "projects") return await this.showProjects(channel, chatId);
      if (this.launchStatus()) return await this.showProjects(channel, chatId);
      const project = this.projects().find(project => project.id === action.projectId);
      if (!project) throw Error("此项目当前不可访问，请重新打开项目列表。");
      if (action.kind === "project") {
        const threads = await this.execute(channel, {id: randomUUID(), kind: "threads", projectId: project.id}) as {id: string; title: string}[];
        await this.send(channel, chatId, card(project.name, "选择已有会话或新建会话。", [
          {title: "新建会话", kind: "new", projectId: project.id},
          ...threads.slice(0, 12).map(thread => ({title: thread.title, kind: "thread", projectId: project.id, threadId: thread.id})),
          {title: "返回项目", kind: "projects"},
        ]));
      } else if (action.kind === "stop" && action.threadId) {
        await this.execute(channel, {id: randomUUID(), kind: "stop", projectId: project.id, threadId: action.threadId});
      } else {
        this.selection = {projectId: project.id, threadId: action.kind === "thread" ? action.threadId : undefined};
        await this.send(channel, chatId, card(project.name, "发送下一条文本消息继续。", [{title: "切换项目", kind: "projects"}]));
      }
    } catch (error) {
      await this.send(channel, chatId, card("远程连接", error instanceof Error ? error.message : "操作失败。"));
    }
  }

  private async handleMessage(channel: LarkChannel, message: NormalizedMessage) {
    const now = Date.now();
    for (const [id, at] of this.messagesSeen) {
      if (at < now - 600_000) this.messagesSeen.delete(id);
    }
    if (this.messagesSeen.has(message.messageId) || this.messagesSeen.size >= 1024 ||
        (message.createTime > 0 && message.createTime < now - 600_000)) return;
    this.messagesSeen.set(message.messageId, now);
    const content = message.content.trim();
    const selection = this.selection;
    if (message.rawContentType !== "text" || !content) return;
    if (!selection || ["项目", "/projects", "帮助"].includes(content)) return this.showProjects(channel, message.chatId);
    const project = this.projects().find(project => project.id === selection.projectId);
    if (!project) return this.showProjects(channel, message.chatId);
    try {
      const before = selection.threadId
        ? await this.execute(channel, {id: randomUUID(), kind: "read", projectId: project.id, threadId: selection.threadId}) as Reply
        : null;
      const existing = new Set(before?.messages.map(item => item.id));
      const {id, title} = await this.execute(channel, {id: randomUUID(), kind: "send", projectId: project.id,
        threadId: selection.threadId, text: content.slice(0, 16_000)}) as {id: string; title: string};
      if (this.selection === selection) this.selection = {...selection, threadId: id};
      const heading = `${project.name} · ${title}`;
      const sent = await this.send(channel, message.chatId, card(heading, "正在运行…", [
        {title: "停止", kind: "stop", projectId: project.id, threadId: id},
      ]));
      for (let attempt = 0; attempt < 240 && this.active(channel); attempt++) {
        await sleep(2500);
        if (!this.active(channel)) return;
        const detail = await this.execute(channel, {id: randomUUID(), kind: "read", projectId: project.id, threadId: id})
          .catch(() => null) as Reply | null;
        if (!detail || detail.running) continue;
        const reply = detail.messages.findLast(item => item.role === "assistant" && !existing.has(item.id));
        if (!reply && !detail.status && attempt < 4) continue;
        if (this.active(channel)) await channel.updateCard(sent.messageId, card(heading, reply?.text ?? detail.status ?? "本轮已结束。"));
        return;
      }
      if (this.active(channel)) await channel.updateCard(sent.messageId, card(heading, "请在电脑或网页查看最新运行状态。"));
    } catch (error) {
      await this.send(channel, message.chatId, card(project.name, error instanceof Error ? error.message : "任务启动失败。"));
    }
  }
}
