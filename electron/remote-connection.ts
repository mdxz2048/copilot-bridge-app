import {randomUUID} from "node:crypto";
import {readFile, rename, stat, writeFile} from "node:fs/promises";
import {basename, join, normalize} from "node:path";
import {z} from "zod";
import type {HttpCloudClient} from "./cloud/http-cloud-client.js";
import {RemoteCodex, resolveProject, type RemoteLaunchStatus, type RemoteOperation, type RemoteProject, type TurnNotification} from "./remote-codex.js";
import {WindowsUserEnvironment} from "./windows-user-environment.js";

const projectSchema = z.object({id: z.uuid(), name: z.string(), path: z.string(), profile: z.string(),
  codexId: z.string().optional(), roots: z.array(z.string()).optional(), enabled: z.boolean().default(true)});
const preferences = z.object({projects: z.array(projectSchema), web: z.boolean()});
const legacyProjects = z.object({
  "app-server-project-id-by-legacy-project-id-by-host": z.record(z.string(), z.record(z.string(), z.string())).optional(),
  "thread-project-assignments": z.record(z.string(), z.object({
    projectKind: z.string(), projectId: z.string().nullish(),
  })).optional(),
  "projectless-thread-ids": z.array(z.string()).optional(),
  "project-order": z.array(z.string()).optional(),
  "local-projects": z.record(z.string(), z.object({name: z.string(), rootPaths: z.array(z.string())})).optional(),
  "electron-saved-workspace-roots": z.array(z.string()).optional(),
});

// Current desktops leave an obsolete JSON snapshot after migration. Never
// merge it into the live index, even if the current project list is empty.
async function readDesktopIndex(profile: string) {
  const file = join(profile, ".codex-global-state.sqlite");
  const exists = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (exists) {
    const {DatabaseSync} = await import("node:sqlite");
    const db = new DatabaseSync(file, {readOnly: true});
    try {
      const keys = Object.keys(legacyProjects.shape);
      const rows = db.prepare("SELECT key, value FROM settings WHERE scope = 'global' AND key IN ("
        + keys.map(() => "?").join(",") + ")").all(...keys);
      return legacyProjects.parse(Object.fromEntries(rows.map(row => [row.key, JSON.parse(String(row.value))])));
    } finally {db.close();}
  }
  const raw = await readFile(join(profile, ".codex-global-state.json"), "utf8")
    .catch((error: NodeJS.ErrnoException) => {if (error.code === "ENOENT") return "{}"; throw error;});
  return legacyProjects.parse(JSON.parse(raw));
}

const settingsSchema = z.record(z.uuid(), preferences);
const id = z.uuid();
const request = z.object({id, comparison: z.string(), browserName: z.string(), createdAt: z.string(), expiresAt: z.string()});
const session = z.object({id, browserName: z.string(), expiresAt: z.string()});
const commandId = {id, projectId: id};
const commandSchema = z.discriminatedUnion("kind", [
  z.object({id, kind: z.literal("launch")}).strict(),
  z.object({...commandId, kind: z.literal("files"), folder: z.string().max(1024)}),
  z.object({...commandId, kind: z.literal("download"), path: z.string().max(1024),
    offset: z.int().nonnegative(), stamp: z.number()}),
  z.object({...commandId, kind: z.literal("upload"), uploadId: id, name: z.string().max(160),
    offset: z.int().nonnegative(), size: z.int().positive().max(104857600), data: z.base64().max(699052)}),
  z.object({...commandId, kind: z.literal("models")}),
  z.object({...commandId, kind: z.literal("threads")}),
  z.object({...commandId, kind: z.literal("read"), threadId: id}),
  z.object({...commandId, kind: z.literal("stop"), threadId: id}),
  z.object({...commandId, kind: z.literal("send"), threadId: id.optional(), text: z.string().trim().min(1).max(16_000),
    model: z.string().min(1).max(160).optional(), effort: z.string().min(1).max(32).optional(),
    attachment: z.string().max(512).optional(),
    image: z.string().max(480000).regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/).optional()}),
]);
const pollSchema = z.object({requests: z.array(request).optional(), sessions: z.array(session).optional(),
  commands: z.array(commandSchema).max(4)});
const pairSchema = z.object({url: z.url(), expiresAt: z.string()});
const ok = z.object({ok: z.literal(true)});
const envName = "CODEX_CLI_PATH";
const matches = (a: string, b: string) => normalize(a).toLowerCase() === normalize(b).toLowerCase();

type Restart = (stillNeeded: () => boolean) => Promise<unknown>;
type Options = {
  codexHome?: string;
  file: string; shim: string; cloud: HttpCloudClient;
  siteOrigin: string | null;
  launchChatGpt: () => Promise<void>;
};

export class RemoteConnection {
  private connectionIssue = "";
  private restartTask: Promise<void> | null = null;
  private restartIssue = "";
  private notification: Promise<unknown> = Promise.resolve();
  private readonly options: Options;
  private readonly codex: RemoteCodex;
  private readonly environment = new WindowsUserEnvironment();
  private readonly shimSettings = new WindowsUserEnvironment("HKCU\\Software\\CopilotBridge\\Remote");
  private readonly loading: Promise<void>;
  private readonly sent = new Map<string, number>();
  private pendingNotifications: TurnNotification[] = [];
  private settings: z.infer<typeof settingsSchema> = {};
  private requests: z.infer<typeof request>[] = [];
  private sessions: z.infer<typeof session>[] = [];
  private pair: z.infer<typeof pairSchema> | null = null;
  private account = "";
  private panelUntil = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sequence: Promise<unknown> = Promise.resolve();
  private error = "";
  private webState = "idle";
  private closed = false;
  private generation = 0;
  private launcherConfigured = false;
  private launchUntil = 0;
  private backgroundLaunch = false;
  private nextRepair = 0;
  private disconnectedSince = 0;
  private publishedProjects = new Set<string>();
  private publishedConnection = -1;
  private publishedUntil = 0;
  private catalog: RemoteProject[] = [];
  private catalogProfile = "";
  private catalogLive = false;
  private catalogConnection = -1;
  private catalogUntil = 0;
  private catalogFailed = false;
  private refreshProjects: Promise<void> | null = null;

  constructor(options: Options) {
    this.options = options;
    this.codex = new RemoteCodex(options.shim);
    this.codex.onTurnFinished = event => {
      if (!this.preferences.web) return;
      this.pendingNotifications.push(event);
      if (this.pendingNotifications.length > 10) this.pendingNotifications.shift();
    };
    this.loading = readFile(options.file, "utf8").then(raw => {
      this.settings = settingsSchema.parse(JSON.parse(raw));
    }).catch(error => {
      if (error?.code !== "ENOENT") this.error = "远程连接设置无法读取，请重新选择要开放的项目。";
    });
  }

  private get preferences() {
    return this.settings[this.account] ??= {projects: [], web: false};
  }

  private requireAccount() {
    const user = this.options.cloud.getCachedUserId();
    if (!user) throw Error("请先登录 Copilot Bridge。");
    this.syncAccount(user);
    return user;
  }

  private syncAccount(user: string) {
    if (this.account === user) return;
    this.generation++;
    this.account = user;
    this.restartIssue = "";
    this.connectionIssue = "";
    this.codex.disconnect();
    this.requests = [];
    this.sessions = [];
    this.pair = null;
    this.webState = "idle";
    this.sent.clear();
    this.pendingNotifications = [];
    this.launcherConfigured = false;
    this.launchUntil = 0;
    this.backgroundLaunch = false;
    this.nextRepair = 0;
    this.disconnectedSince = 0;
    this.publishedProjects.clear();
    this.catalog = [];
    this.catalogProfile = "";
    this.catalogUntil = 0;
    this.catalogFailed = false;
  }

  private available() {
    return this.codex.ready && this.catalogLive ? this.projectChoices().filter(project => project.enabled) : [];
  }

  private projectChoices() {
    const profile = this.codex.profile ?? this.options.codexHome;
    if (!this.account || !profile || this.catalogConnection !== this.codex.connectionVersion
      || !matches(this.catalogProfile, profile)) return [];
    const saved = this.preferences.projects.filter(project => matches(project.profile, profile));
    return this.catalog.map(project => {
      const stored = saved.find(item => item.id === project.id);
      const roots = project.roots ?? [project.path];
      const permitted = new Set((stored?.roots ?? (stored ? [stored.path] : [])).map(path => normalize(path).toLowerCase()));
      return {...project, enabled: Boolean(stored?.enabled && permitted.size === roots.length
        && roots.every(path => permitted.has(normalize(path).toLowerCase())))};
    });
  }

  private updateProjectChoices() {
    const profile = this.codex.profile ?? this.options.codexHome;
    const connection = this.codex.connectionVersion;
    const live = this.codex.ready;
    if (!profile || (!live && this.panelUntil <= Date.now())) {this.catalogUntil = 0; return;}
    if (this.refreshProjects || (matches(this.catalogProfile, profile) && this.catalogConnection === connection
      && this.catalogLive === live && this.catalogUntil > Date.now())) return;
    const generation = this.generation;
    const stale = () => generation !== this.generation || this.codex.ready !== live
      || (this.codex.profile ?? this.options.codexHome) !== profile || this.codex.connectionVersion !== connection;
    this.refreshProjects = (async () => {
      const projects = live ? await this.codex.listProjects() : null;
      const {legacy, order, assignments} = await this.desktopProjects(profile);
      const candidates = projects?.slice().sort((a, b) =>
        (order.get(a.id ?? "") ?? Infinity) - (order.get(b.id ?? "") ?? Infinity)) ?? legacy;
      const resolved = await Promise.all(candidates.map(async candidate => ({...candidate,
        paths: [...new Set((await Promise.all(candidate.paths.map(path => resolveProject(path).catch(() => null))))
          .filter((path): path is string => path !== null))]})));
      if (stale()) return;
      const previous = matches(this.catalogProfile, profile) ? this.catalog : [];
      const saved = this.preferences.projects.filter(project => matches(project.profile, profile));
      const pathCounts = new Map<string, number>();
      for (const candidate of resolved) for (const path of candidate.paths)
        pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
      this.catalog = resolved.flatMap(candidate => {
        const [path] = candidate.paths;
        if (!path) return [];
        const stored = saved.find(project => candidate.id && project.codexId === candidate.id)
          ?? saved.find(project => !project.codexId && candidate.paths.length === 1 && pathCounts.get(path) === 1 && matches(project.path, path))
          ?? previous.find(project => candidate.id ? project.codexId === candidate.id : !project.codexId && matches(project.path, path));
        return [{id: stored?.id ?? randomUUID(), name: (candidate.name.trim() || basename(path)).slice(0, 120),
          path, profile, codexId: candidate.id, roots: candidate.paths, assignments: projects ? assignments : undefined,
          unassignedRoots: candidate.paths.filter(root => pathCounts.get(root) === 1)}];
      });
      this.catalogLive = live;
      this.catalogProfile = profile;
      this.catalogConnection = connection;
      this.catalogFailed = false;
      this.catalogUntil = Date.now() + 6_000;
    })().catch(() => {
      if (stale()) return;
      this.catalog = [];
      this.catalogLive = live;
      this.catalogProfile = profile;
      this.catalogConnection = connection;
      this.catalogFailed = true;
      this.catalogUntil = Date.now() + 4_000;
    }).finally(() => {this.refreshProjects = null;});
  }

  private async desktopProjects(profile: string) {
    const state = await readDesktopIndex(profile);
    const hosts = state["app-server-project-id-by-legacy-project-id-by-host"] ?? {};
    const mapping = Object.entries(hosts).find(([host]) =>
      host.startsWith("local:") && matches(host.slice(6), profile))?.[1] ?? {};
    const order = new Map<string, number>();
    for (const [index, id] of (state["project-order"] ?? []).entries()) {
      order.set(id, index);
      if (mapping[id]) order.set(mapping[id], index);
    }
    const assignments = new Map<string, string | null>();
    for (const [id, item] of Object.entries(state["thread-project-assignments"] ?? {})) {
      assignments.set(id, item.projectKind === "local" && item.projectId
        ? mapping[item.projectId] ?? item.projectId : null);
    }
    for (const id of state["projectless-thread-ids"] ?? []) assignments.set(id, null);
    const local = Object.entries(state["local-projects"] ?? {});
    const legacy = local.length
      ? local.sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity))
        .map(([, project]) => ({id: undefined, name: project.name, paths: project.rootPaths}))
      : (state["electron-saved-workspace-roots"] ?? []).map(path => ({id: undefined, name: "", paths: [path]}));
    return {legacy, order, assignments};
  }

  private async save() {
    const temp = this.options.file + ".tmp";
    await writeFile(temp, JSON.stringify(this.settings), {mode: 0o600});
    await rename(temp, this.options.file);
  }

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.sequence.then(async () => {await this.loading; return fn();});
    this.sequence = task.catch(() => {});
    return task;
  }

  start() {
    if (this.closed || this.timer) return;
    const tick = async () => {
      await this.loading;
      await this.poll().catch(() => {
        this.webState = "failed";
      });
      if (!this.closed) this.timer = setTimeout(() => void tick(), 2400);
    };
    this.timer = setTimeout(() => void tick(), 300);
  }

  async status() {
    await this.loading;
    this.requireAccount();
    this.panelUntil = Date.now() + 10_000;
    this.updateProjectChoices();
    return {
      ready: this.codex.ready,
      restarting: !this.codex.ready && !!this.restartTask,
      retryNeeded: !this.codex.ready && (Boolean(this.restartIssue) || this.launchStatus() === "failed"),
      connectionIssue: this.codex.ready ? "" : this.restartIssue || (this.launchUntil > Date.now()
        ? "正在连接 ChatGPT…" : this.connectionIssue),
      preview: !this.codex.ready || !this.catalogLive,
      projects: this.projectChoices().map(({id, name, path, enabled}) => ({id, name, path, enabled})),
      projectsLoading: Boolean(this.refreshProjects)
        && (this.catalogConnection !== this.codex.connectionVersion || this.catalog.length === 0),
      projectsError: this.catalogConnection === this.codex.connectionVersion && this.catalogFailed,
      webState: this.webState,
      webReady: this.preferences.web && this.webState === "ready" && Date.now() < this.publishedUntil
        && this.publishedConnection === this.codex.connectionVersion
        && this.available().some(project => this.publishedProjects.has(project.id)),
      pair: this.pair && Date.parse(this.pair.expiresAt) > Date.now() ? this.pair : null,
      requests: this.requests.filter(item => Date.parse(item.expiresAt) > Date.now()),
      sessions: this.sessions.filter(item => Date.parse(item.expiresAt) > Date.now()),
      error: this.error,
    };
  }

  // Local desktop integration works before cloud authentication and after logout.
  configureLauncher() {
    return this.mutate(async () => {
      if (this.closed) return;
      await this.prepareCodex(false, true);
      await this.notification;
    });
  }

  private async prepareCodex(background = false, verify = false) {
    const existing = await this.environment.read(envName);
    const configured = Boolean(existing && matches(existing, this.options.shim));
    if (configured && !verify) {
      this.launcherConfigured = true;
      return;
    }
    // Respect an unrelated CLI explicitly selected outside Bridge.
    if (background && existing && basename(existing).toLowerCase() !== "codex-shim.exe") {
      throw Error("Codex 启动路径已更改，请在远程连接中重新连接。");
    }
    await this.codex.shim("--bridge-probe").catch(() => {
      throw Error("当前 Codex 版本或安装方式暂不支持远程连接。");
    });
    if (!configured) await this.installLauncher(existing);
    this.launcherConfigured = true;
    // A busy window can delay the broadcast after the registry write has already succeeded.
    this.notification = this.codex.shim("--bridge-notify").catch(() => {});
  }

  private async installLauncher(existing: string | null) {
    const previous = await this.shimSettings.read("PreviousCodexCliPath");
    try {
      if (existing && basename(existing).toLowerCase() !== "codex-shim.exe") {
        await this.shimSettings.write("PreviousCodexCliPath", existing);
      }
      await this.environment.write(envName, this.options.shim);
    } catch {
      await this.shimSettings.write("PreviousCodexCliPath", previous).catch(() => {});
      throw Error("无法保存本机 Codex 远程设置，请检查 Windows 当前用户的设置权限后重试。");
    }
  }

  // Polls and QR renewals never restart the desktop.
  private async ensureConnected(restart: Restart) {
    if (this.codex.ready || this.restartTask) return;
    if (this.backgroundLaunch) {
      this.backgroundLaunch = false;
      this.launchUntil = 0;
    }
    if (this.launchUntil > Date.now()) return;
    const generation = this.generation;
    const current = () => !this.closed && generation === this.generation
      && this.account === this.options.cloud.getCachedUserId();
    this.restartIssue = "";
    try {await this.codex.connect(); return;} catch { /* No live runtime yet. */ }
    if (!current() || this.codex.ready || this.launchUntil > Date.now()) return;
    const needed = () => current() && !this.codex.ready;
    this.restartTask = (async () => {
      try {
        await this.notification;
        if (!needed()) return;
        await restart(needed);
        if (needed()) this.launchUntil = Date.now() + 50_000;
      } catch (error) {
        if (needed()) this.restartIssue = error instanceof Error ? error.message : "ChatGPT 重启失败，请重新打开远程连接。";
      } finally {
        this.restartTask = null;
      }
    })();
  }

  setProjectEnabled(projectId: string, enabled: boolean) {
    return this.mutate(async () => {
      this.requireAccount();
      if (!this.codex.ready || !this.catalogLive) throw Error("请等待 ChatGPT 连接后再修改权限。");
      const selected = this.projectChoices().find(project => project.id === id.parse(projectId));
      if (!selected) throw Error("找不到这个项目，请刷新列表。");
      if (selected.enabled === enabled) return;
      const preferences = this.preferences;
      if (enabled) {
        const count = this.available().length;
        if (count >= 50) throw Error("最多可勾选 50 个项目。");
        if (await resolveProject(selected.path) !== selected.path) throw Error("项目目录已变更，请重新选择。");
      }
      const previous = preferences.projects;
      const {unassignedRoots: _unassignedRoots, assignments: _assignments, ...grant} = selected;
      preferences.projects = [...previous.filter(project => project.id !== selected.id), {...grant, enabled}];
      try {await this.save();} catch (error) {preferences.projects = previous; throw error;}
    });
  }

  openWeb(renew: boolean, restart: Restart) {
    return this.mutate(async () => {
      const account = this.requireAccount();
      const generation = this.generation;
      const active = () => !this.closed && this.account === account && this.options.cloud.getCachedUserId() === account
        && this.generation === generation;
      await this.prepareCodex();
      if (!active()) throw Error("远程连接账号已变化。");
      if (!renew) await this.ensureConnected(restart);
      if (!active()) throw Error("远程连接账号已变化。");
      this.panelUntil = Date.now() + 10_000;
      if (!renew && (this.requests.some(item => Date.parse(item.expiresAt) > Date.now()) ||
        (this.pair && Date.parse(this.pair.expiresAt) > Date.now()))) return;
      const pair = await this.options.cloud.remoteWorkspace("pair", pairSchema, {});
      if (!active()) throw Error("远程连接账号已变化。");
      const url = new URL(pair.url);
      const safeOrigin = this.options.siteOrigin ?? "";
      if (url.origin !== safeOrigin || url.pathname !== "/remote" || !/^#pair=[\w-]{43}$/.test(url.hash))
        throw Error("服务器返回的二维码地址无效。");
      this.preferences.web = true;
      await this.save();
      this.requests = [];
      this.pair = pair;
      return pair;
    });
  }

  approve(requestId: string, approve: boolean) {
    return this.mutate(async () => {
      this.requireAccount();
      const verified = id.parse(requestId);
      await this.options.cloud.remoteWorkspace("pair/" + verified, ok, {approve: z.boolean().parse(approve)});
      this.requests = this.requests.filter(item => item.id !== verified);
      this.pair = null;
    });
  }

  revoke(sessionId?: string) {
    return this.mutate(async () => {
      this.requireAccount();
      if (!sessionId) return this.disableWeb();
      const verified = id.parse(sessionId);
      await this.options.cloud.remoteWorkspace("revoke", ok, {sessionId: verified});
      this.sessions = this.sessions.filter(item => item.id !== verified);
    });
  }

  private async disableWeb() {
    this.preferences.web = false;
    if (this.backgroundLaunch) {
      this.backgroundLaunch = false;
      this.launchUntil = 0;
    }
    this.publishedProjects.clear();
    this.requests = [];
    this.sessions = [];
    this.pair = null;
    this.webState = "idle";
    await this.save();
    await this.options.cloud.remoteWorkspace("revoke", ok, {});
  }

  async logout() {
    await this.mutate(async () => {
      const account = this.options.cloud.getCachedUserId();
      if (!account) return;
      this.syncAccount(account);
      this.preferences.web = false;
      await this.save().catch(() => {this.error = "无法保存远程连接设置。";});
      this.syncAccount("");
    });
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.syncAccount("");
  }

  private async poll() {
    if (this.closed) return;
    const user = this.options.cloud.getCachedUserId() ?? "";
    this.syncAccount(user);
    if (!user) return;
    const generation = this.generation;
    const panel = this.panelUntil > Date.now();
    if (!this.preferences.web && !panel) {
      if (this.codex.ready) this.codex.disconnect();
      this.launcherConfigured = false;
      this.disconnectedSince = 0;
      return;
    }
    const current = () => !this.closed && generation === this.generation && this.options.cloud.getCachedUserId() === user;
    const registry = await this.environment.read(envName);
    if (!current()) return;
    this.launcherConfigured = Boolean(registry && matches(registry, this.options.shim));
    if (this.preferences.web && !this.launcherConfigured && Date.now() >= this.nextRepair) {
      this.nextRepair = Date.now() + 30_000;
      await this.mutate(async () => {
        if (current() && this.preferences.web) await this.prepareCodex(true);
      }).catch(error => {
        if (current()) this.connectionIssue = error.message;
      });
      if (!current()) return;
    }
    // A running runtime can still be reachable after a launcher path change.
    if (!this.codex.ready) {
      try {
        await this.codex.connect();
      } catch {
        if (!current()) return;
        if (this.launcherConfigured) this.connectionIssue = "正在重连本机 Codex…";
      }
    }
    if (!current()) return;
    if (this.codex.ready) {
      this.disconnectedSince = 0;
      this.backgroundLaunch = false;
      this.launchUntil = 0;
      this.restartIssue = "";
      this.connectionIssue = "";
    } else if (this.preferences.web && this.launcherConfigured && !this.restartTask && !this.restartIssue) {
      this.disconnectedSince ||= Date.now();
      // Give an already starting desktop time to publish its runtime. Background
      // recovery only activates the app, never stops a running desktop.
      if (Date.now() - this.disconnectedSince >= 5000 && !this.launchUntil) {
        this.backgroundLaunch = true;
        this.launchUntil = Date.now() + 50_000;
        void this.notification.then(async () => {
          if (current() && this.backgroundLaunch && this.preferences.web && !this.codex.ready && !this.restartTask) {
            await this.options.launchChatGpt();
          }
        }).catch(() => {
          if (current() && this.backgroundLaunch && !this.codex.ready) this.launchUntil = Date.now();
        });
      }
      if (this.launchUntil && this.launchUntil <= Date.now()) {
        this.connectionIssue = "未能连接本机 Codex，请重试连接。";
      }
    }
    this.updateProjectChoices();
    const online = this.preferences.web;
    if (!online && !panel) return;
    const connection = this.codex.connectionVersion;
    const projects = online ? this.available().map(({id, name}) => ({id, name})) : [];
    const publishedAt = Date.now();
    const notifications = online && this.pendingNotifications.length ? this.pendingNotifications.splice(0, 10) : undefined;
    let response;
    try {
      response = await this.options.cloud.remoteWorkspace("poll", pollSchema, {
        online, files: true, composer: true, ready: this.codex.ready, includeAccounts: panel,
        stage: this.connectionStage(),
        launch: online && this.launcherConfigured ? this.launchStatus() ?? "available" : null,
        projects,
        ...(notifications ? {notifications} : {}),
      });
    } catch (error) {
      if (notifications?.length) this.pendingNotifications = [...notifications, ...this.pendingNotifications].slice(0, 10);
      throw error;
    }
    if (generation !== this.generation || this.options.cloud.getCachedUserId() !== user) return;
    this.publishedProjects = new Set(projects.map(project => project.id));
    this.publishedConnection = connection;
    this.publishedUntil = publishedAt + 16_000;
    this.webState = "ready";
    if (response.requests) this.requests = response.requests;
    if (response.sessions) this.sessions = response.sessions;
    const time = Date.now();
    for (const [key, at] of this.sent) {
      if (at < time - 60_000) this.sent.delete(key);
    }
    for (const command of response.commands) {
      if (this.sent.has(command.id)) continue;
      this.sent.set(command.id, time);
      void this.execute(command, user, generation);
    }
  }

  private connectionStage() {
    if (this.codex.ready) {
      if (this.catalogFailed) return "projects_failed";
      if (!this.catalogLive || this.catalogConnection !== this.codex.connectionVersion) return "syncing";
      return "connected";
    }
    if (!this.launcherConfigured) return "launcher_missing";
    if (this.restartIssue || (this.launchUntil && this.launchUntil <= Date.now())) return "launch_failed";
    if (this.restartTask || this.launchUntil > Date.now()) return "starting";
    return "waiting_runtime";
  }

  private launchStatus(): RemoteLaunchStatus {
    if (!this.launcherConfigured || this.codex.ready) return null;
    if (this.restartTask || this.launchUntil > Date.now()) return "starting";
    return this.launchUntil === 0 ? "available" : "failed";
  }

  private async launchChatGpt(allowed: () => boolean) {
    const registry = await this.environment.read(envName);
    if (!allowed()) throw Error("远程连接已关闭。");
    if (!registry || !matches(registry, this.options.shim)) throw Error("请先在电脑上完成远程连接配置。");
    if (this.codex.ready) return {starting: false};
    if (this.restartTask || this.launchUntil > Date.now()) return {starting: true};
    const generation = this.generation;
    this.launchUntil = Date.now() + 50_000;
    this.backgroundLaunch = false;
    void this.options.launchChatGpt().catch(() => {
      if (generation === this.generation) this.launchUntil = Date.now();
    });
    return {starting: true};
  }

  private async perform(command: RemoteOperation, permitted: () => boolean) {
    const account = this.account;
    const signedIn = () => permitted() && this.account === account && this.options.cloud.getCachedUserId() === account;
    if (command.kind === "launch") return this.launchChatGpt(signedIn);
    const project = this.available().find(item => item.id === command.projectId);
    const allowed = () => signedIn() && this.available().some(item => item.id === command.projectId);
    if (!project || !allowed()) throw Error("此项目未开放或本机 Codex 尚未连接。");
    const result = await this.codex.perform(project, command, allowed).catch(error => {
      if (error?.syscall) throw Error("无法读取或保存文件，请检查项目权限及可用空间。");
      throw error;
    });
    if (!allowed()) throw Error("此项目的远程访问权限已变化。");
    return result;
  }

  private async execute(command: RemoteOperation, user: string, generation: number) {
    const active = () => generation === this.generation && this.options.cloud.getCachedUserId() === user;
    let result;
    try {
      result = {ok: true, data: await this.perform(command, () => active() && this.preferences.web)};
    } catch (error) {
      result = {ok: false, message: error instanceof Error && !(error instanceof z.ZodError)
        ? error.message.slice(0, 240) : "本机 Codex 返回了无法识别的会话数据。"};
    }
    if (active()) await this.options.cloud.remoteWorkspace("result/" + command.id, ok, result).catch(() => {});
  }
}
