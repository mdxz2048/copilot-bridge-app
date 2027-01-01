import {attachmentInput, fileCommand, projectReference, type FileCommand} from "./remote-files.js";
import {execFile} from "node:child_process";
import {realpath, stat} from "node:fs/promises";
import {isAbsolute, normalize, parse} from "node:path";
import {promisify} from "node:util";
import WebSocket from "ws";
import {z} from "zod";

const execute = promisify(execFile);
const runtimeSchema = z.object({url: z.string().regex(/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
  token: z.base64(), profile: z.string().min(1), pid: z.number().positive()});
const messagePart = z.object({
  type: z.string(), text: z.string().nullish(), path: z.string().nullish(), url: z.string().nullish(),
});
const turnItem = z.preprocess(value => {
  if (typeof value !== "object" || value === null || !("type" in value)) return value;
  // Tool and reasoning records have their own content schemas and aren't rendered here.
  if (value.type === "userMessage" || value.type === "agentMessage") return value;
  return {type: value.type, id: "id" in value ? value.id : undefined};
}, z.object({
  id: z.string(), type: z.string(), text: z.string().nullish(), content: z.array(messagePart).nullish(),
}));
const turnSchema = z.object({id: z.string(), status: z.string(), items: z.array(turnItem)});
const threadSchema = z.object({
  id: z.uuid(), cwd: z.string(), name: z.string().nullish(), preview: z.string().optional(),
  projectId: z.string().nullish(),
  updatedAt: z.number().optional(), status: z.object({type: z.string(), activeFlags: z.array(z.string()).optional()}).optional(),
  turns: z.array(turnSchema).default([]),
});
const turnsPage = z.object({data: z.array(turnSchema)});
type CodexThread = z.infer<typeof threadSchema>;
type Line = {id: string; role: "user" | "assistant"; text: string; files?: string[]; image?: string};
export type RemoteProject = {id: string; name: string; path: string; profile: string; codexId?: string;
  roots?: string[]; unassignedRoots?: string[]; assignments?: Map<string, string | null>};
export type CodexProject = {id?: string; name: string; paths: string[]};
const projectPage = z.object({data: z.array(z.object({id: z.string(), name: z.string(),
  roots: z.array(z.object({path: z.string()}))})), nextCursor: z.string().nullish()});
export type RemoteCommand =
  | ({id: string; projectId: string} & FileCommand)
  | {id: string; kind: "threads" | "models"; projectId: string}
  | {id: string; kind: "read" | "stop"; projectId: string; threadId: string}
  | {id: string; kind: "send"; projectId: string; threadId?: string; text: string; model?: string; effort?: string; image?: string; attachment?: string};
export type RemoteOperation = RemoteCommand | {id: string; kind: "launch"};
export type RemoteLaunchStatus = "available" | "starting" | "failed" | null;
export type TurnNotification = {id: string; projectName: string; title: string; preview?: string; status: "completed" | "failed"};

function summarizePreview(chunks?: Map<string, string>) {
  if (!chunks?.size) return undefined;
  const joined = [...chunks.values()].join("\n")
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/!\[[^\]\n]*\]\([^)\n]+\)/g, "[图片]")
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1")
    .replace(/[`#>*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!joined) return undefined;
  return joined.length > 120 ? joined.slice(0, 119) + "…" : joined;
}

export async function resolveProject(path: string) {
  if (!isAbsolute(path)) throw Error("请选择本机项目目录。");
  const dir = await realpath(path);
  if (!(await stat(dir)).isDirectory() || normalize(dir) === parse(dir).root)
    throw Error("请选择具体项目目录。");
  return dir;
}

function samePath(a: string, b: string) {
  return process.platform === "win32"
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b);
}

export class RemoteCodex {
  private socket: WebSocket | null = null;
  private runtime: z.infer<typeof runtimeSchema> | null = null;
  private connecting: Promise<void> | null = null;
  private generation = 0;
  private serial = 0;
  private readonly pending = new Map<number, {resolve: (value: unknown) => void; reject: (error: Error) => void}>();
  private readonly active = new Map<string, {turnId: string; chunks: Map<string, string>}>();
  private readonly watched = new Set<string>();
  private readonly mutating = new Set<string>();
  private readonly recent = new Map<string, {title: string; projectId: string}>();
  private readonly threadMeta = new Map<string, {projectName: string; title: string}>();
  private readonly pwaTurns = new Set<string>();
  onTurnFinished?: (event: TurnNotification) => void;

  constructor(privateShimPath: string) {
    this.shimPath = privateShimPath;
  }

  readonly shimPath: string;

  get profile() {return this.runtime?.profile ?? null;}
  get ready() {return this.socket?.readyState === WebSocket.OPEN && this.runtime !== null;}
  get connectionVersion() {return this.generation;}

  async shim(command: "--bridge-probe" | "--bridge-notify" | "--bridge-runtime") {
    const {stdout} = await execute(this.shimPath, [command], {
      windowsHide: true,
      timeout: command === "--bridge-notify" ? 30_000 : 4_000,
    });
    return stdout;
  }

  connect() {
    if (this.ready) return Promise.resolve();
    this.connecting ??= this.open().finally(() => {this.connecting = null;});
    return this.connecting;
  }

  private async open() {
    const generation = this.generation;
    const runtime = runtimeSchema.parse(JSON.parse(await this.shim("--bridge-runtime")));
    const token = Buffer.from(runtime.token, "base64").toString("utf8");
    if (generation !== this.generation || !/^[a-f0-9]{64}$/.test(token)) throw Error("Codex 联动未就绪。");
    const socket = new WebSocket(runtime.url, {headers: {Authorization: "Bearer " + token}, handshakeTimeout: 2200,
      maxPayload: 32 * 1024 * 1024, followRedirects: false, perMessageDeflate: false});
    this.socket = socket;
    socket.on("message", raw => this.receive(raw.toString()));
    socket.on("error", () => {});
    socket.once("close", () => {if (this.socket === socket) this.disconnect();});
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
        socket.once("close", () => reject(Error("本机 Codex 已断开。")));
      });
      const initialized = await this.rpc("initialize", {clientInfo: {name: "copilot-bridge-remote", version: "0.1.0"},
        capabilities: {experimentalApi: true}});
      if (generation !== this.generation) throw Error("Codex 联动已暂停。");
      socket.send(JSON.stringify({jsonrpc: "2.0", method: "initialized"}));
      const {codexHome} = z.object({codexHome: z.string().refine(isAbsolute).optional()}).parse(initialized);
      this.runtime = {...runtime, profile: codexHome ?? runtime.profile};
      // A suspended machine can leave a dead socket reporting OPEN.
      let awaitingPong = false;
      socket.on("pong", () => {awaitingPong = false;});
      const heartbeat = setInterval(() => {
        if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
        if (awaitingPong) {
          this.disconnect();
          return;
        }
        awaitingPong = true;
        socket.ping();
      }, 10_000);
      heartbeat.unref();
      socket.once("close", () => clearInterval(heartbeat));
    } catch {
      if (this.socket === socket) this.disconnect();
      throw Error("无法建立本机 Codex 连接。");
    }
  }

  disconnect() {
    this.generation++;
    const socket = this.socket;
    this.socket = null;
    this.runtime = null;
    socket?.terminate();
    for (const request of this.pending.values()) request.reject(Error("本机 Codex 已断开。"));
    this.pending.clear();
    this.active.clear();
    this.watched.clear();
    this.mutating.clear();
    this.recent.clear();
    this.threadMeta.clear();
    this.pwaTurns.clear();
  }

  private rpc(method: string, params: object) {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) throw Error("本机 Codex 尚未连接。");
    const id = ++this.serial;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("本机 Codex 请求超时，请刷新会话状态。"));
      }, 7_000);
      this.pending.set(id, {
        resolve: value => {clearTimeout(timer); resolve(value);},
        reject: error => {clearTimeout(timer); reject(error);},
      });
      socket.send(JSON.stringify({jsonrpc: "2.0", id, method, params}), error => {
        if (error) {
          this.pending.get(id)?.reject(Error("本机 Codex 已断开。"));
          this.pending.delete(id);
        }
      });
    });
  }

  private receive(raw: string) {
    let message;
    try {message = JSON.parse(raw);} catch {return;}
    if (typeof message?.id === "number" && !message.method) {
      const waiting = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) waiting?.reject(Object.assign(Error("Codex 拒绝了此请求，请在电脑上查看会话状态。"),
        {rpcCode: message.error.code}));
      else waiting?.resolve(message.result);
      return;
    }
    const params = message?.params;
    if (!params || typeof params.threadId !== "string" || !this.watched.has(params.threadId)) return;
    if (message.method === "turn/started" && typeof params.turn?.id === "string") {
      this.active.set(params.threadId, {turnId: params.turn.id, chunks: new Map()});
    }
    if (message.method === "item/agentMessage/delta" && typeof params.itemId === "string" && typeof params.delta === "string") {
      const turn = this.active.get(params.threadId);
      if (turn && turn.turnId === params.turnId && (turn.chunks.size < 50 || turn.chunks.has(params.itemId))) {
        turn.chunks.set(params.itemId, ((turn.chunks.get(params.itemId) ?? "") + params.delta).slice(0, 16_000));
      }
    }
    if (message.method === "item/completed" && params.item?.type === "agentMessage"
      && typeof params.item?.id === "string" && typeof params.item?.text === "string") {
      const turn = this.active.get(params.threadId);
      if (turn && (!params.turnId || turn.turnId === params.turnId)) {
        turn.chunks.set(params.item.id, params.item.text.slice(0, 16_000));
      }
    }
    if (message.method === "turn/completed" && typeof params.turn?.id === "string") {
      const turn = this.active.get(params.threadId);
      const chunks = turn && turn.turnId === params.turn.id ? turn.chunks : undefined;
      if (turn && turn.turnId === params.turn.id) this.active.delete(params.threadId);
      const fromPwa = this.pwaTurns.delete(params.threadId);
      const turnStatus = typeof params.turn?.status === "string" ? params.turn.status : "completed";
      if (fromPwa && turnStatus !== "interrupted") {
        const meta = this.threadMeta.get(params.threadId);
        this.onTurnFinished?.({
          id: params.turn.id.slice(0, 120),
          projectName: (meta?.projectName || "项目").slice(0, 120),
          title: (meta?.title || "会话").slice(0, 160),
          preview: summarizePreview(chunks),
          status: turnStatus === "failed" ? "failed" : "completed",
        });
      }
    }
  }

  private async checkedThread(project: RemoteProject, threadId: string, includeTurns: boolean) {
    const {thread} = z.object({thread: threadSchema}).parse(await this.rpc("thread/read", {threadId, includeTurns}));
    const cwd = await realpath(thread.cwd).catch(() => "");
    if (thread.id !== threadId || !cwd || !this.ownsThread(project, thread, cwd)) throw Error("会话不属于已开放的项目。");
    return thread;
  }

  private async readTurns(project: RemoteProject, threadId: string, limit: number) {
    try {
      const page = turnsPage.parse(await this.rpc("thread/turns/list",
        {threadId, limit, itemsView: "full", sortDirection: "desc"}));
      return page.data.reverse();
    } catch {
      return (await this.checkedThread(project, threadId, true)).turns.slice(-limit);
    }
  }

  private watch(id: string) {
    if (!this.watched.has(id) && this.watched.size >= 100) {
      const unused = [...this.watched].find(key => !this.active.has(key));
      if (unused) {
        this.watched.delete(unused);
        this.recent.delete(unused);
        this.threadMeta.delete(unused);
        void this.rpc("thread/unsubscribe", {threadId: unused}).catch(() => {});
      }
    }
    this.watched.add(id);
  }

  private summary(thread: CodexThread) {
    return {id: thread.id, title: (thread.name || thread.preview || "新会话").slice(0, 120),
      updatedAt: thread.updatedAt, running: this.active.has(thread.id) || thread.status?.type === "active"};
  }

  async listProjects(): Promise<CodexProject[] | null> {
    const projects: CodexProject[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.rpc("project/list", {cursor, limit: 100}).catch((error: unknown) => {
        if (!cursor && error instanceof Error && "rpcCode" in error && error.rpcCode === -32601) return null;
        throw error;
      });
      if (result === null) return null;
      const page = projectPage.parse(result);
      projects.push(...page.data.map(project => ({id: project.id, name: project.name,
        paths: project.roots.map(root => root.path)})));
      cursor = page.nextCursor || undefined;
      if (cursor && cursors.has(cursor)) throw Error("无法读取本机 Codex 项目列表。");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return projects;
  }

  private ownsThread(project: RemoteProject, thread: CodexThread, cwd: string) {
    if (thread.projectId && project.codexId !== thread.projectId) return false;
    const assigned = project.assignments?.get(thread.id);
    if (!thread.projectId && assigned !== undefined && assigned !== project.codexId) return false;
    const roots = thread.projectId || assigned ? project.roots : project.unassignedRoots;
    return (roots ?? [project.path]).some(root => samePath(root, cwd));
  }

  private async listModels() {
    const {data} = z.object({data: z.array(z.object({
      model: z.string(), displayName: z.string(), hidden: z.boolean(), defaultReasoningEffort: z.string(),
      supportedReasoningEfforts: z.array(z.object({reasoningEffort: z.string()})),
    }))}).parse(await this.rpc("model/list", {limit: 100, includeHidden: false}));
    return data.filter(item => !item.hidden).map(item => ({
      model: item.model, name: item.displayName, defaultEffort: item.defaultReasoningEffort,
      efforts: item.supportedReasoningEfforts.map(option => option.reasoningEffort),
    }));
  }

  async perform(project: RemoteProject, command: RemoteCommand, allowed: () => boolean) {
    const originalPath = await realpath(project.path).catch(() => "");
    if (!this.profile || !samePath(this.profile, project.profile) || !originalPath || !samePath(originalPath, project.path) || !allowed())
      throw Error("此项目未在当前 Codex 环境开放。");
    if (command.kind === "files" || command.kind === "download" || command.kind === "upload")
      return fileCommand(project.path, command);
    if (command.kind === "models") return this.listModels();
    if (command.kind === "threads") {
      const roots = project.roots ?? [project.path];
      const filters = project.codexId ? [roots] : roots;
      const pages = await Promise.all(filters.map(cwd => this.rpc("thread/list", {cwd, modelProviders: [], limit: 40, sortKey: "updated_at"})));
      const data = pages.flatMap(page => z.object({data: z.array(threadSchema)}).parse(page).data);
      const checks = await Promise.all(data.map(async thread => this.ownsThread(project, thread, await realpath(thread.cwd).catch(() => ""))));
      const threads = data.filter((_thread, index) => checks[index]).map(thread => this.summary(thread))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 40);
      for (const [id, item] of this.recent) {
        if (!project.codexId && item.projectId === project.id && !threads.some(thread => thread.id === id))
          threads.push({id, title: item.title, updatedAt: undefined, running: this.active.has(id)});
      }
      return threads;
    }
    if (command.kind === "read") {
      const thread = await this.checkedThread(project, command.threadId, false);
      const turns = await this.readTurns(project, thread.id, 30);
      const live = this.active.get(thread.id);
      const messages = new Map<string, Line>();
      for (const turn of turns) {
        for (const item of turn.items) {
          if (item.type === "userMessage") {
            const text = item.content?.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
            const files = (item.content ?? []).flatMap(part => {
              if (!part.path || !["localImage", "localAudio", "mention"].includes(part.type)) return [];
              const path = projectReference(project.path, part.path);
              return path ? [path] : [];
            });
            const image = item.content?.find(part => part.type === "image" && part.url && part.url.length <= 480000
              && /^data:image\/(jpeg|png|webp);base64,/.test(part.url))?.url ?? undefined;
            const label = text || (files.length || image ? "" : "附件请在电脑上查看");
            if (item.content?.length) messages.set(item.id, {id: item.id, role: "user", text: label.slice(0, 16_000), files, image});
          } else if (item.type === "agentMessage" && item.text) {
            messages.set(item.id, {id: item.id, role: "assistant", text: item.text.slice(0, 16_000)});
          }
        }
      }
      for (const [id, text] of live?.chunks ?? []) {
        if (text.length > (messages.get(id)?.text.length ?? 0)) messages.set(id, {id, role: "assistant", text});
      }
      const lines: Line[] = [];
      let budget = 100_000;
      let imageBudget = 480000;
      for (const line of [...messages.values()].reverse()) {
        if (budget <= 0) break;
        const files = new Set(line.files);
        for (const match of line.text.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
          const path = projectReference(project.path, match[1]);
          if (path) files.add(path);
        }
        if (line.image && line.image.length > imageBudget) {
          line.image = undefined;
          line.text ||= "图片请在电脑上查看";
        }
        imageBudget -= line.image?.length ?? 0;
        lines.unshift({...line, files: [...files].slice(0, 16), text: line.text.slice(0, budget)});
        budget -= line.text.length;
      }
      const latest = turns.at(-1);
      const status = thread.status?.activeFlags?.includes("waitingOnApproval") ? "等待本机 Codex 审批。"
        : latest?.status === "failed" ? "本轮执行失败，请在电脑上查看详情。" : undefined;
      const running = Boolean(live || thread.status?.type === "active" || latest?.status === "inProgress");
      this.threadMeta.set(thread.id, {projectName: project.name, title: this.summary(thread).title});
      return {messages: lines, running,
        updatedAt: thread.updatedAt, status};
    }
    if (command.kind === "stop") {
      const thread = await this.checkedThread(project, command.threadId, false);
      const turnId = this.active.get(thread.id)?.turnId
        ?? (await this.readTurns(project, thread.id, 1)).findLast(turn => turn.status === "inProgress")?.id;
      if (!allowed()) throw Error("远程连接已暂停。");
      if (turnId) await this.rpc("turn/interrupt", {threadId: thread.id, turnId});
      return {ok: true};
    }
    if (command.kind !== "send") throw Error("未知远程操作。");
    const key = command.threadId ?? project.id;
    if (this.mutating.has(key)) throw Error("这个会话正在接收消息。");
    this.mutating.add(key);
    try {
      if (command.model || command.effort) {
        const entry = (await this.listModels()).find(item => item.model === command.model);
        if (!entry || (command.effort && !entry.efforts.includes(command.effort)))
          throw Error("当前电脑不支持所选模型或推理强度，请重新选择。");
        if (!allowed()) throw Error("远程连接已暂停。");
      }
      const attachments = command.attachment ? await attachmentInput(project.path, command.attachment) : [];
      const text = command.attachment
        ? command.text + "\n\n[" + command.attachment.split("/").pop() + "](" + command.attachment + ")"
        : command.text;
      let id = command.threadId;
      let title = command.text.slice(0, 100);
      if (id) {
        const thread = await this.checkedThread(project, id, false);
        if (thread.status?.type === "active" || this.active.has(id)) throw Error("当前轮次仍在运行。");
        title = this.summary(thread).title;
        this.watch(id);
        await this.rpc("thread/resume", {threadId: id, excludeTurns: true});
        const current = await this.checkedThread(project, id, false);
        if (current.status?.type === "active" || this.active.has(id)) throw Error("当前轮次仍在运行。");
      } else {
        if (!allowed()) throw Error("远程连接已暂停。");
        const {thread} = z.object({thread: threadSchema}).parse(await this.rpc("thread/start", {cwd: project.path, projectId: project.codexId}));
        if (!this.ownsThread(project, thread, await realpath(thread.cwd))) throw Error("Codex 返回了不同的项目目录。");
        id = thread.id;
        this.watch(id);
      }
      if (!allowed()) throw Error("远程连接已暂停。");
      this.threadMeta.set(id, {projectName: project.name, title});
      this.pwaTurns.add(id);
      try {
        await this.rpc("turn/start", {threadId: id, clientUserMessageId: command.id,
          model: command.model, effort: command.effort,
          input: [{type: "text", text, text_elements: []}, ...attachments,
            ...(command.image ? [{type: "image", url: command.image}] : [])]});
      } catch (error) {
        this.pwaTurns.delete(id);
        throw error;
      }
      this.recent.set(id, {title, projectId: project.id});
      return {id, title};
    } finally {
      this.mutating.delete(key);
    }
  }
}
