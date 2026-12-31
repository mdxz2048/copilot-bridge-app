import { createBridgeRecovery } from './bridge-recovery.js';
import {inviteMessage} from "./invite-message.js";
import { ConversationCache } from './cloud/conversation-cache.js';
import { safeStorage } from 'electron';
import { BridgeTrace } from './cloud/bridge-trace.js';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, nativeTheme, net, session, shell, Tray } from "electron";
import { UpdateManager } from './update-manager.js';
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BridgeManager } from "./bridge-manager.js";
import { ChatGptManager, type ChatGptStatus } from "./chatgpt-manager.js";
import { type ProfileId, type ProfileStatus } from "./profile-store.js";
import { GatewayProfileStore } from "./gateway-profile-store.js";
import { cloudActivationModel, syncModelCatalog } from "./model-catalog.js";
import { SettingsStore, type AppSettings } from "./settings-store.js";
import { requireCloudMode, requireCloudTarget, migrateCloudMode } from "./cloud-mode-policy.js";
import {
  cloudRegistrationUrl,
  resolveCloudRuntimeConfiguration,
  StaticCloudConfigurationProvider,
} from "./cloud/cloud-config.js";
import { DeviceIdentityStore } from "./cloud/device-identity.js";
import { DeviceKeyStore } from "./cloud/device-proof.js";
import { CloudFoundation } from "./cloud/cloud-foundation.js";
import { SavedLogins } from "./cloud/saved-logins.js";
import {SupportMail} from './cloud/support-mail.js';
import { createFocusRefresh } from "./cloud/focus-refresh.js";
import { IosBeta } from "./ios-beta.js";
import { HttpCloudClient } from "./cloud/http-cloud-client.js";
import { DirectBridge } from "./cloud/direct-transport.js";
import {
  cloudCredentialTarget,
  cloudDeviceKeyTarget,
  CloudTokenSession,
  WindowsCredentialManagerTokenStore,
} from "./cloud/token-store.js";
import {
  WindowsPasswordVaultCredentialManager,
} from "./cloud/windows-credential-manager.js";
import { RemoteBridgeServer } from "./cloud/remote-bridge-server.js";
import { FailureFeedbackOutbox } from "./cloud/failure-feedback.js";
import { performServiceSwitch } from "./service-switcher.js";
import { configureDesktopOnStartup, restoreSignedOutProfile, prepareOfficialClientConnection, restartOfficialClientForProfile } from "./official-client-flow.js";
import { RemoteConnection } from "./remote-connection.js";

const bridgeHome = join(process.env.USERPROFILE ?? "", ".copilot-bridge", "profiles", "bridge", "codex-home");
const originalHome = join(process.env.USERPROFILE ?? "", ".codex");
const proxyEntrypoint = app.isPackaged
  ? join(
      process.resourcesPath,
      "app.asar.unpacked",
      "node_modules",
      "copilot-sdk-proxy",
      "dist",
      "cli.js",
    )
  : join(app.getAppPath(), "node_modules", "copilot-sdk-proxy", "dist", "cli.js");
const effectiveCodexHome = process.env.CODEX_HOME || originalHome;
const localCredentialTarget = `CopilotBridge.LocalGateway.${app.getPath("userData").replace(/[^a-zA-Z0-9]/g, "_")}`;
const localCredentials = new WindowsPasswordVaultCredentialManager();
let localGatewayKey: string | null = null;
let startupWarning:string|null=null;
const helperPath = app.isPackaged
  ? join(process.resourcesPath, "gateway-runtime", "gateway-token-helper.mjs")
  : join(app.getAppPath(), "dist-electron", "gateway-token-helper.mjs");
const modelCatalogPath = join(app.getPath("userData"), "bridge", "model-catalog.json");
const profileStore = new GatewayProfileStore(effectiveCodexHome,
  join(app.getPath("userData"), "gateway-switch.json"), nodePathForCurrentBuild(), [helperPath, localCredentialTarget],
  "http://127.0.0.1:8787/v1", modelCatalogPath);
const chatGptManager = new ChatGptManager(logDiagnostic, { offlineDirectory:join(app.getPath("userData"),"official-client") });
function nodePathForCurrentBuild(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "node-runtime", "node.exe")
    : join(app.getAppPath(), "resources", "node-runtime", "node.exe");
}
const settingsStore = new SettingsStore(join(app.getPath("userData"), "settings.json"));
const cloudRuntimeConfiguration = resolveCloudRuntimeConfiguration({
  isPackaged: app.isPackaged,
});
const cloudConfiguration = new StaticCloudConfigurationProvider(
  cloudRuntimeConfiguration,
);
const cloudDeviceIdentity = new DeviceIdentityStore(
  join(app.getPath("userData"), "cloud-device.json"),
  app.getVersion(),
);
const cloudBaseUrl = cloudRuntimeConfiguration.gatewayBaseUrl;
if (!cloudBaseUrl) {
  throw new Error("Cloud base URL is unavailable.");
}
const cloudTokens = new CloudTokenSession(
  new WindowsCredentialManagerTokenStore(
    new WindowsPasswordVaultCredentialManager(),
    cloudCredentialTarget(cloudBaseUrl, app.getPath("userData")),
  ),
);
const savedLogins = new SavedLogins(join(app.getPath('userData'), 'cloud-saved-logins.enc'), new URL(cloudBaseUrl).origin, safeStorage);
const directBridge = process.platform==="win32" && cloudBaseUrl==="https://ai.mddxz.top"
  && process.env.BRIDGE_DISABLE_NETWORK!=="1"
  ? new DirectBridge({executable:app.isPackaged ? join(process.resourcesPath,"bridge-net.exe")
    : join(app.getAppPath(),"tools","bridge-net","bridge-net.exe")}) : undefined;
const cloudClient = new HttpCloudClient({
  direct:directBridge,
  baseUrl: cloudBaseUrl,
  fetch: process.platform === "win32" ? async (input, init) => {
    // Node fetch does not use the Windows system proxy configured for Electron.
    const url = input instanceof Request ? input.url : String(input);
    await app.whenReady();
    const route = await session.defaultSession.resolveProxy(url);
    if (route && route !== "DIRECT") {
      return net.fetch(input instanceof Request ? input : url, { ...init, credentials: "omit" });
    }
    return globalThis.fetch(input, init);
  } : undefined,
  tokens: cloudTokens,
  devices: cloudDeviceIdentity,
  deviceKeys: new DeviceKeyStore(
    new WindowsPasswordVaultCredentialManager(),
    cloudDeviceKeyTarget(cloudBaseUrl, app.getPath("userData")),
  ),
});
directBridge?.configure(cloudClient.networkRequest.bind(cloudClient));
const remoteConnection = new RemoteConnection({
  codexHome: effectiveCodexHome,
  file: join(app.getPath("userData"), "remote-connection.json"),
  shim: app.isPackaged ? join(process.resourcesPath, "codex-shim.exe")
    : join(app.getAppPath(), "tools", "codex-shim", "codex-shim.exe"),
  cloud: cloudClient, siteOrigin: new URL(cloudBaseUrl).origin,
  launchChatGpt: () => chatGptManager.launch(),
});
const supportMail=new SupportMail();
const failureFeedback=new FailureFeedbackOutbox({
  path:join(app.getPath("userData"),"diagnostics","failure-outbox.enc"),encryption:safeStorage,
  owner:()=>cloudClient.getCachedUserId(),upload:report=>cloudClient.submitFailureFeedback(report),
});
const updater = new UpdateManager({
  currentVersion: app.getVersion(), baseUrl: cloudBaseUrl,
  directory: join(app.getPath('userData'), 'updates'),
  // NSIS caches the installer even after a manual website installation.
  installedInstaller: app.isPackaged && process.platform === 'win32' && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'copilot-bridge-app-updater', 'installer.exe') : undefined,
  latest: async () => (await cloudClient.getLatestRelease()).release,
  changed: status => broadcast('update:status', status),
});
let installingUpdate = false;
async function installUpdate(): Promise<void> {
  if (installingUpdate) return;
  installingUpdate = true;
  try {
    const path = await updater.installer();
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
    await bridgeManager.stop().catch(() => undefined);
    app.quit();
  } catch (error) { installingUpdate = false; throw error; }
}
async function checkForUpdates(manual = false): Promise<void> {
  if (isIsolatedTestInstance && !manual) return;
  await updater.check();
}
function checkUpdatesOnOpen(): void {
  void checkForUpdates().catch(error => logDiagnostic(`Update failed: ${error instanceof Error ? error.message : String(error)}`));
}
const cloudFoundation = new CloudFoundation(
  cloudClient,
  cloudConfiguration,
  cloudDeviceIdentity,
  app.getVersion(),
);
const remoteBridge = new RemoteBridgeServer(
  cloudClient,
  8787,
  (error) => {
    void cloudFoundation.handleRequestError(error).then(async (status) => {
      if (status.authState === "DEVICE_REVOKED") {
        directBridge?.stop();
        await cloudTokens.clear();
        const bridge = await remoteBridge.stop();
        broadcast("bridge:status", bridge);
      }
      broadcast("cloud:status", status);
    });
  },
  undefined,
  async (target) => {
    const { status } = await cloudFoundation.reconcileResponse(target);
    broadcast("cloud:status", status);
  },
  {
    onConnectionObserved: async () => {
      const before = await profileStore.getStatus();
      if (before.pendingProfile !== 'bridge' || before.activeProfile !== 'bridge') return;
      const status = await profileStore.acknowledgeBridgeActivity();
      broadcast('profile:status', status);
    },
    cache: new ConversationCache(join(app.getPath("userData"), "cloud-conversations.enc"),safeStorage),
    trace: new BridgeTrace(join(app.getPath("userData"), "diagnostics")),
    getApiKey: async () => localGatewayKey,
    getModel: async () => (await settingsStore.read()).backendModel,
    // Model and reasoning are chosen in the ChatGPT desktop picker. The saved
    // Bridge mode is retained only for older clients that send no effort.
    getReasoning: async () => null,
    failureFeedback:{appVersion:app.getVersion(),ownerUserId:()=>cloudClient.getCachedUserId(),submit:report=>{supportMail.record(report);failureFeedback.enqueue(report);}},
  },
);
const bridgeManager = new BridgeManager(
  app.getPath("userData"),
  proxyEntrypoint,
  nodePathForCurrentBuild(),
  runtimePathForCurrentBuild(),
  bridgeHome,
  8787,
  remoteBridge,
  async () => localGatewayKey,
);
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let currentSettings: AppSettings | null = null;
const isIsolatedTestInstance = process.argv.some((argument) =>
  argument.startsWith("--user-data-dir="),
);

const bridgeStartedAt = Date.now() - process.uptime() * 1000;
const manageDesktop = process.platform === "win32" && !isIsolatedTestInstance;
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

function logDiagnostic(message: string): void {
  const logPath = join(app.getPath("userData"), "copilot-bridge.log");
  void mkdir(app.getPath("userData"), { recursive: true })
    .then(() => appendFile(logPath, `${new Date().toISOString()} ${message}\n`, "utf8"))
    .catch(() => undefined);
}

function runtimePathForCurrentBuild(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "copilot-runtime", "copilot.exe")
    : join(app.getAppPath(), "node_modules", "@github", "copilot-win32-x64", "copilot.exe");
}

let launcherSetup: Promise<void> | undefined;
function ensureDesktopLauncher(): Promise<void> {
  if (!manageDesktop) return Promise.resolve();
  launcherSetup ??= remoteConnection.configureLauncher().catch(error => {
    launcherSetup = undefined;
    throw error;
  });
  return launcherSetup;
}

function sendChatGptStatus(status: ChatGptStatus): void {
  if (status.state === "INSTALLED") {
    // A first installation can complete after the initial launcher probe.
    void ensureDesktopLauncher().catch(() => logDiagnostic("Desktop launcher setup unavailable"));
  }
  broadcast("chatgpt:status", status);
}

async function prepareBridgeEnvironment(): Promise<void> {
  try { await prepareLocalCredentials();startupWarning=null; }
  catch(error){startupWarning=error instanceof Error?error.message:'本地连接初始化失败，请稍后重试。';throw error;}
}

async function prepareLocalCredentials(): Promise<void> {
  await mkdir(bridgeHome, { recursive: true });
  const configPath = join(bridgeHome, "config.toml");
  if (!existsSync(configPath)) {
    await writeFile(
      configPath,
      `model = "gpt-5.5"
model_provider = "copilot_bridge"
approval_policy = "on-request"
sandbox_mode = "danger-full-access"

[model_providers.copilot_bridge]
name = "Copilot Bridge"
base_url = "http://127.0.0.1:8787/v1"
env_key = "COPILOT_BRIDGE_API_KEY"
wire_api = "responses"
`,
      "utf8",
    );
  }
  localGatewayKey = await localCredentials.read(localCredentialTarget);
  if (!localGatewayKey) {
    localGatewayKey = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    await localCredentials.write(localCredentialTarget, localGatewayKey);
  }
}

async function startBridge(): Promise<void> {
  if(!localGatewayKey)await prepareBridgeEnvironment();
  const settings = await settingsStore.read();
  requireCloudMode(settings);
  const status = await bridgeManager.start(settings);
  broadcast("bridge:status", status);
  refreshTray();
}

const recoverCloudBridge = createBridgeRecovery({
  eligible: async () => {
    const [cloud, profile, settings] = await Promise.all([cloudFoundation.getStatus(), profileStore.getStatus(), settingsStore.read()]);
    return settings.backendMode === 'REMOTE' && profile.activeProfile === 'bridge'
      && cloud.authState === 'AUTHENTICATED' && cloud.serviceStatus === 'AVAILABLE' && !cloud.lastError;
  },
  status: () => bridgeManager.getStatus(),
  start: async () => { await startBridge(); return bridgeManager.getStatus(); },
});

async function refreshCloudStatus(): Promise<void> {
  try {
    const status = await cloudFoundation.refresh();
    broadcast("cloud:status", status);
    if(status.loginDeviceLimit)return;
    await recoverCloudBridge(true);
    const settings = await settingsStore.read();
    if (
      settings.backendMode === "REMOTE"
      && status.serviceStatus !== "AVAILABLE"
    ) {
      const bridge = await bridgeManager.stop();
      broadcast("bridge:status", bridge);
      refreshTray();
    }
  } catch (error) {
    logDiagnostic(
      `Cloud status refresh failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    broadcast("cloud:status", await cloudFoundation.getStatus());
  }
}

const refreshCloudOnFocus = createFocusRefresh(
  () => cloudTokens.getAccessToken() !== null,
  refreshCloudStatus,
);

async function switchAiService(
  target: AppSettings["backendMode"],
): Promise<{
  settings: AppSettings;
  bridge: ReturnType<BridgeManager["getStatus"]>;
  models: Awaited<ReturnType<BridgeManager["models"]>>;
}> {
  requireCloudTarget(target);
  try {
    await requireInstalledChatGpt();
    const result = await performServiceSwitch(target, {
      readSettings: () => settingsStore.read(),
      writeSettings: (settings) => settingsStore.write(settings),
      refreshCloud: () => cloudFoundation.refresh(),
      restartBridge: (settings) => bridgeManager.restart(settings),
      listModels: () => bridgeManager.models(),
    });
    currentSettings = result.settings;
    broadcast("bridge:status", result.bridge);
    refreshTray();
    return result;
  } catch (error) {
    broadcast("bridge:status", bridgeManager.getStatus());
    refreshTray();
    throw error;
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(channel, payload);
  }
}
async function requireInstalledChatGpt(): Promise<void> {
  const status = await chatGptManager.detect();
  sendChatGptStatus(status);
  if (status.state !== 'INSTALLED') throw new Error('请先安装 ChatGPT，安装完成后才能开启或切换 Bridge。');
}

function applicationIconPath() {
  return join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(),"resources"),"icons",process.platform === "win32" ? "bridge.ico" : "bridge.png");
}

function createTrayIcon() {
  return nativeImage.createFromPath(applicationIconPath());
}

function ensureTray(): void {
  if (tray) return;
  tray = new Tray(createTrayIcon());
  tray.on("click", focusMainWindow);
  refreshTray();
}

function refreshTray(): void {
  if (!tray) return;
  const bridge = bridgeManager.getStatus();
  const profile = "模型网关";
  tray.setToolTip(`Copilot Bridge — ${bridge.state === "ready" ? "正常" : bridge.message}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Copilot Bridge", enabled: false },
    { label: bridge.state === "ready" ? "● Bridge 正常" : `○ ${bridge.message}`, enabled: false },
    { type: "separator" },
    { label: "打开 Copilot Bridge", click: focusMainWindow },
    {
      label: "重新启动 Bridge",
      click: () => {
        void settingsStore.read().then((settings) => { requireCloudMode(settings); return bridgeManager.restart(settings); }).then((status) => {
          broadcast("bridge:status", status);
          refreshTray();
        });
      },
    },
    { label: `当前环境：${profile}`, enabled: false },
    { type: "separator" },
    { label: "退出", click: () => { isQuitting = true; app.quit(); } },
  ]));
}

function titleBarOverlayColors() {
  return nativeTheme.shouldUseDarkColors
    ? { color: "#1D2938", symbolColor: "#F5F8FE", height: 48 }
    : { color: "#FFFFFF", symbolColor: "#152234", height: 48 };
}

function updateTitleBarOverlay(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitleBarOverlay(titleBarOverlayColors());
  }
}

function applyTheme(theme: AppSettings["theme"]): void {
  nativeTheme.themeSource = theme === "dark" ? "dark" : "light";
  updateTitleBarOverlay();
}

function createWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow();
    return;
  }
  const window = new BrowserWindow({
    icon: applicationIconPath(),
    width: 900,
    height: 700,
    minWidth: 720,
    minHeight: 520,
    center: true,
    titleBarStyle: "hidden",
    titleBarOverlay: titleBarOverlayColors(),
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow = window;
  window.webContents.once("did-finish-load", () => {
    if(isIsolatedTestInstance)return;
    void chatGptManager.ensureInstalledOnOpen(sendChatGptStatus,
      () => shell.openExternal(ChatGptManager.storeUri()),
      () => shell.openExternal(ChatGptManager.downloadPageUri()))
      .catch(error=>logDiagnostic(`Automatic official installation check failed: ${error instanceof Error?error.message:String(error)}`));
  });
  checkUpdatesOnOpen();
  window.on("closed", () => {
    logDiagnostic("Bridge window closed");
    if (mainWindow === window) {
      mainWindow = null;
    }
  });
  window.on("focus", () => {
    void chatGptManager.refreshStatus(sendChatGptStatus);
    void refreshCloudOnFocus()?.catch((error: unknown) => {
      logDiagnostic(`Cloud focus refresh failed: ${
        error instanceof Error ? error.message : String(error)
      }`);
    });
  });
  window.on("close", (event) => {
    if (isQuitting || currentSettings?.minimizeToTray === false) return;
    event.preventDefault();
    logDiagnostic("Bridge window hidden; gateway remains running");
    window.hide();
  });
  window.webContents.on("console-message", (_event, _level, message, line, sourceId) => {
    logDiagnostic(`renderer ${sourceId}:${String(line)} ${message}`);
  });
  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl) => {
    logDiagnostic(`load failed ${String(errorCode)} ${errorDescription} ${validatedUrl}`);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    logDiagnostic(`renderer process gone: ${details.reason}`);
  });
  const rendererPath = join(import.meta.dirname, "..", "dist-renderer", "index.html");
  logDiagnostic(`loading renderer ${rendererPath}`);
  void window
    .loadFile(rendererPath)
    .catch((error: unknown) => {
      logDiagnostic(`load exception: ${error instanceof Error ? error.message : String(error)}`);
    });
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  checkUpdatesOnOpen();
}

app.whenReady().then(async () => {
  if(process.platform === "win32") app.setAppUserModelId(app.getName()==='Copilot Bridge Preview'?'com.copilotbridge.desktop.preview':'com.copilotbridge.desktop');
  if (!hasSingleInstanceLock) return;
  Menu.setApplicationMenu(null);
  nativeTheme.on("updated", updateTitleBarOverlay);
  let settings = await settingsStore.read();
  let legacyRestoreFailed=false;
  try{
    settings=await migrateCloudMode(settings,{
      isBridgeActive:async()=> (await profileStore.getStatus()).activeProfile==="bridge",
      restoreOriginal:()=>profileStore.activate("original"),
      writeSettings:next=>settingsStore.write(next),
    });
  }catch(error){legacyRestoreFailed=true;logDiagnostic(`Legacy connection restore failed: ${error instanceof Error?error.message:String(error)}`);}
  if (manageDesktop && !legacyRestoreFailed) {
    await restoreSignedOutProfile({
      getProfile: () => profileStore.getStatus(),
      hasSession: async () => Boolean(cloudTokens.getAccessToken() || await cloudTokens.readRefreshToken()),
      restoreOriginal: () => profileStore.activate("original"),
    }).catch(() => logDiagnostic("Could not verify signed-out desktop profile"));
  }
  if (!legacyRestoreFailed) {
    await profileStore.repairCatalog().catch(error => logDiagnostic("Catalog repair failed: " + error.name));
  }
  currentSettings = settings;
  await prepareBridgeEnvironment().catch(error=>logDiagnostic(`Local gateway initialization failed: ${error instanceof Error?error.name:'UnknownError'}`));
  applyTheme(settings.theme);
  if (!isIsolatedTestInstance) {
    app.setLoginItemSettings({
      openAtLogin: settings.autoLaunch,
      args: ["--autostart"],
    });
  }
  ipcMain.handle("profile:status", () => profileStore.getStatus());
  const prepareOfficialConnection=() => prepareOfficialClientConnection({
    getProfile:()=>profileStore.getStatus(),
    startBridge:async()=>{
      await prepareBridgeEnvironment();
      const settings=await settingsStore.read();requireCloudMode(settings);
      const status=await bridgeManager.start(settings);
      broadcast("bridge:status",status);refreshTray();return status;
    },
  });
  let restarting: Promise<ProfileStatus> | undefined;
  function restartOfficial(stillNeeded = () => true, expectedStart?: number) {
    restarting ??= restartOfficialClientForProfile({
      prepare: prepareOfficialConnection,
      restart: async () => {
        if (!stillNeeded()) throw Error("已取消本次远程连接重启。");
        await chatGptManager.restart(expectedStart);
      },
      acknowledge: () => profileStore.acknowledgeRestart(),
    }).then(status => {
      broadcast("profile:status", status);
      return status;
    }).finally(() => {restarting = undefined;});
    return restarting;
  }
  if (manageDesktop) {
    void configureDesktopOnStartup({
      bridgeStartedAt,
      configureLauncher: ensureDesktopLauncher,
      detect: () => chatGptManager.detect(),
      restart: startedAt => restartOfficial(() => !isQuitting, startedAt),
    }).catch(error => {
      logDiagnostic("Desktop startup integration failed: " + (error instanceof Error ? error.message : "unknown"));
    }).finally(() => remoteConnection.start());
  } else {
    remoteConnection.start();
  }
  app.once("before-quit", () => remoteConnection.close());
  if (process.platform === "win32") {
    const tools = app.isPackaged ? join(process.resourcesPath,"ios-tools") : join(app.getAppPath(),"resources","ios-tools");
    const beta = new IosBeta(cloudClient, tools, join(app.getPath("userData"),"ios-beta.json"),app.getVersion());
    ipcMain.handle("ios:nearby", () => beta.nearby());
    ipcMain.handle("ios:status", () => beta.status());
    ipcMain.handle("ios:perform", (_event, input:unknown) => beta.perform(input));
    app.once("before-quit", () => beta.close());
  }
  ipcMain.handle("remote:status", () => remoteConnection.status());
  ipcMain.handle("remote:open", (_event, renew: unknown) => {
    return remoteConnection.openWeb(renew === true, restartOfficial);
  });
  ipcMain.handle("remote:project-enabled", (_event, id: string, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw Error("项目状态无效。");
    return remoteConnection.setProjectEnabled(id, enabled);
  });
  ipcMain.handle("remote:approve", (_event, id: string, approved: boolean) => remoteConnection.approve(id, approved));
  ipcMain.handle("remote:revoke", (_event, id?: string) => remoteConnection.revoke(id));
  ipcMain.handle("app:version", () => app.getVersion());
  ipcMain.handle('invite:message', async () => {
  const [summary,configuration]=await Promise.all([cloudClient.getReferralSummary(),cloudClient.getClientConfig().catch(()=>null)]);
  return inviteMessage(cloudBaseUrl,summary.code,configuration?.inviteCampaign);
});
ipcMain.handle('update:status', () => updater.status);
  ipcMain.handle('update:check', () => checkForUpdates(true));
  ipcMain.handle('update:install', () => installUpdate());
  ipcMain.handle("app:startup-warning",()=>startupWarning);
  ipcMain.handle("profile:activate", async (_event, target: ProfileId) => {
    let selectedModel: string | null = null;
    if (target === 'bridge') {
      await requireInstalledChatGpt();
      const current = await settingsStore.read();
      requireCloudMode(current);
      await prepareBridgeEnvironment();
      const models = await remoteBridge.models();
      await syncModelCatalog(modelCatalogPath, models);
      selectedModel = cloudActivationModel(models, current.backendModel);
      if (!selectedModel) {
        if ((await profileStore.getStatus()).activeProfile === "bridge")
          broadcast("profile:status", await profileStore.activate("original"));
        throw new Error("当前没有可用的 Cloud 模型，已保留原账号连接。");
      }
      if (selectedModel !== current.backendModel) {
        currentSettings = { ...current, backendModel: selectedModel };
        await settingsStore.write(currentSettings);
      }
    }
    const status = await profileStore.activate(target, selectedModel);
    broadcast("profile:status", status);
    return status;
  });
  ipcMain.handle("profile:acknowledge-restart", () => profileStore.acknowledgeRestart());
  ipcMain.handle("profile:prepare-bridge", prepareBridgeEnvironment);
  ipcMain.handle("system:restart", () => {
    throw new Error("自动重启已暂时禁用。请先解决 Windows 蓝屏问题，再手动重启以应用环境切换。");
  });
  ipcMain.handle("network:status",()=>directBridge?.status() ?? DirectBridge.idle());
  ipcMain.handle("bridge:status", () => bridgeManager.getStatus());
  ipcMain.handle("chatgpt:status", () => chatGptManager.refreshStatus());
  ipcMain.handle("chatgpt:install", async () => {
    if ((await chatGptManager.refreshStatus(sendChatGptStatus)).state === "INSTALLED") return;
    chatGptManager.install(sendChatGptStatus, () => shell.openExternal(ChatGptManager.storeUri()), () => shell.openExternal(ChatGptManager.downloadPageUri()));
  });
  ipcMain.handle("chatgpt:download", async () => {
    await chatGptManager.installOffline(join(app.getPath("userData"), "official-client"), sendChatGptStatus);
  });
  ipcMain.handle("chatgpt:install-cancel", async () => {
    const cancelled = chatGptManager.cancelInstall();
    const detected = await chatGptManager.refreshStatus();
    if (detected.state === "INSTALLED") { sendChatGptStatus(detected); return; }
    sendChatGptStatus(cancelled
      ? { state: "NOT_INSTALLED", message: "已取消安装包下载。商店安装不受影响，完成后会自动检测。" }
      : { state: "INSTALLING", step: "INSTALLING", message: "Windows 正在完成安装，请稍候；关闭此窗口不会中止系统安装。" });
  });
  ipcMain.handle("chatgpt:launch", async () => {
    await ensureDesktopLauncher().catch(() => logDiagnostic("Launching official desktop without Bridge integration"));
    await prepareOfficialConnection();
    await chatGptManager.launch();
  });
  ipcMain.handle("chatgpt:restart", () => restartOfficial());
  ipcMain.handle("diagnostics:get", async () => ({
    appVersion: app.getVersion(),
    bridge: bridgeManager.getStatus(),
    chatGpt: await chatGptManager.detect(),
    profile: await profileStore.getStatus(),
    settings: await settingsStore.read(),
  }));
  ipcMain.handle("bridge:start", async () => {
    await startBridge();
    return bridgeManager.getStatus();
  });
  ipcMain.handle("bridge:restart", async () => {
    const settings=await settingsStore.read();requireCloudMode(settings);
    const status = await bridgeManager.restart(settings);
    broadcast("bridge:status", status);
    return status;
  });
  ipcMain.handle("bridge:models", () => bridgeManager.models());
  ipcMain.handle(
    "service:switch",
    (_event, target: AppSettings["backendMode"]) => switchAiService(target),
  );
  ipcMain.handle("cloud:status", () => cloudFoundation.getStatus());
  ipcMain.handle("cloud:login", async (
    _event,
    credentials: { email: string; password: string; replaceDeviceId?: string; remember?: boolean },
  ) => {
    const status = await cloudFoundation.login(credentials);
    if (status.authState === 'AUTHENTICATED') {
      try {
        if (credentials.remember !== false) await savedLogins.save(credentials.email, credentials.password);
        else await savedLogins.forget(credentials.email);
      } catch { broadcast('cloud:credential-warning', '登录成功，但此电脑未能保存密码，请下次手动输入。'); }
    }
    broadcast("cloud:status", status);
    if(status.loginDeviceLimit)return status;
    const settings = await settingsStore.read();
    if (settings.backendMode === "REMOTE") {
      requireCloudMode(settings);
      const bridge = await bridgeManager.restart(settings);
      broadcast("bridge:status", bridge);
      refreshTray();
    }
    return status;
  });
  ipcMain.handle('cloud:saved-logins', () => savedLogins.list());
  ipcMain.handle('cloud:saved-login', (_event, email: string) => savedLogins.get(email));
  ipcMain.handle('cloud:forget-login', (_event, email: string) => savedLogins.forget(email));
  ipcMain.handle("cloud:logout", async () => {
    await remoteConnection.logout();
    const status = await cloudFoundation.logout();
    if (manageDesktop && (await profileStore.getStatus()).activeProfile === "bridge") {
      broadcast("profile:status", await profileStore.activate("original"));
    }
    broadcast("cloud:status", status);
    return status;
  });
  ipcMain.handle("cloud:refresh", async () => {
    cloudClient.retryConnection();
    await refreshCloudStatus();
    return cloudFoundation.getStatus();
  });
  ipcMain.handle("cloud:manage-account", async () => {
    const configuration = await cloudConfiguration.get();
    if (!configuration.accountManagementUrl) {
      throw new Error("当前环境未配置账号管理页面。");
    }
    await shell.openExternal(configuration.accountManagementUrl);
  });
  ipcMain.handle('support:compose',async(_event,issue?:unknown)=>{
    const url=supportMail.draft(cloudClient.getCachedUserId(),app.getVersion(),issue);
    try{await shell.openExternal(url);}catch{throw new Error('无法打开默认邮件应用，请复制邮箱 zhipeng2048@gmail.com 联系管理员。');}
  });
  ipcMain.handle('account:bills',(_event,page:number,kind:string)=>cloudClient.listBills(page,kind));
  ipcMain.handle('account:consumption',(_event,range:string,deviceId?:string,page?:number)=>cloudClient.listConsumption(range,deviceId,page));
  ipcMain.handle('account:consumption-detail',(_event,id:string)=>cloudClient.getConsumption(id));
  ipcMain.handle('account:feedback-list',(_event,page:number)=>cloudClient.listFeedback(page));
  ipcMain.handle('account:feedback-submit',(_event,input:import('./cloud/account-features.js').FeedbackInput)=>cloudClient.submitFeedback(input));
  ipcMain.handle("cloud:open-registration", async () => {
    const url = cloudRegistrationUrl(await cloudConfiguration.get());
    if (!url) throw new Error("当前环境未配置可信的网站注册地址。");
    await shell.openExternal(url);
  });
  ipcMain.handle("cloud:manage-subscription", async () => {
    const configuration = await cloudConfiguration.get();
    if (!configuration.subscriptionManagementUrl) {
      throw new Error("当前环境未配置订阅管理页面。");
    }
    await shell.openExternal(configuration.subscriptionManagementUrl);
  });
  ipcMain.handle("cloud:open-release", async () => {
    await checkForUpdates(true);
  });
  ipcMain.handle("cloud:device-revoke", async (_event, id: string) => {
    const status = await cloudFoundation.revokeDevice(id);
    broadcast("cloud:status", status);
    return status;
  });
  ipcMain.handle("cloud:device-rename", async (
    _event,
    request: { id: string; deviceName: string },
  ) => {
    const status = await cloudFoundation.renameDevice(
      request.id,
      request.deviceName,
    );
    broadcast("cloud:status", status);
    return status;
  });
  ipcMain.handle("cloud:referral-apply", async (_event, code: string) => {
    const status = await cloudFoundation.applyReferral(code);
    broadcast("cloud:status", status);
    return status;
  });
  const purchaseAuth=async()=>{if((await cloudFoundation.getStatus()).authState!=="AUTHENTICATED")throw new Error("请先登录账号。");};
  ipcMain.handle('reward:list',async()=>{await purchaseAuth();return cloudClient.getRewardNotices();});
  ipcMain.handle('reward:ack',async(_event,id:string)=>{await purchaseAuth();return cloudClient.acknowledgeReward(id);});
  ipcMain.handle('purchase:options', () => cloudClient.getPurchaseOptions());
  ipcMain.handle('purchase:create',async()=>{await purchaseAuth();return cloudClient.createPurchaseTicket();});
  ipcMain.handle('purchase:list',async(_event,page:number,status:string)=>{await purchaseAuth();return cloudClient.listPurchaseClaims(page,status);});
  ipcMain.handle('purchase:status',async(_event,id:string)=>{await purchaseAuth();return cloudClient.getPurchaseTicketStatus(id);});
  ipcMain.handle('purchase:notices',async()=>{await purchaseAuth();return cloudClient.getPurchaseNotices();});
  ipcMain.handle('purchase:ack',async(_event,id:string,attempt:number)=>{await purchaseAuth();return cloudClient.acknowledgePurchaseNotice(id,attempt);});
  ipcMain.handle("cloud:usage-settlement", (_event, responseId: string) =>
    cloudFoundation.getUsageSettlement(responseId));
  const unsupportedProvider = () => { throw new Error("Bridge 仅支持 Cloud，不再提供独立 API 连接选择。"); };
  ipcMain.handle("cloud:provider-connect", unsupportedProvider);
  ipcMain.handle("cloud:provider-activate", unsupportedProvider);
  ipcMain.handle("cloud:provider-disconnect", async (_event, id: string) => {
    const status = await cloudFoundation.deleteProviderConnection(id);
    const current = await settingsStore.read();
    if (current.providerConnectionId === id) {
      const next = { ...current, providerConnectionId: null };
      await settingsStore.write(next);
      currentSettings = next;
      const bridge = await bridgeManager.restart(next);
      broadcast("bridge:status", bridge);
    }
    broadcast("cloud:status", status);
    return status;
  });
  ipcMain.handle("settings:get", () => settingsStore.read());
  ipcMain.handle("settings:update", async (_event, next: AppSettings) => {
    requireCloudMode(next);
    const previous = await settingsStore.read();
    if (previous.backendMode !== next.backendMode) {
      throw new Error("请通过“切换 AI 服务”更改当前服务。");
    }
    await settingsStore.write(next);
    currentSettings = next;
    applyTheme(next.theme);
    if (!isIsolatedTestInstance) {
      app.setLoginItemSettings({
        openAtLogin: next.autoLaunch,
        args: ["--autostart"],
      });
    }
    const requiresBridgeRestart =
      previous.backendModel !== next.backendModel
      || previous.reasoningEffort !== next.reasoningEffort
      || previous.reasoningMode !== next.reasoningMode
      || previous.backendMode !== next.backendMode;
    const status = next.backendMode === "REMOTE"
      ? requiresBridgeRestart ? await remoteBridge.restart() : remoteBridge.getStatus()
      : requiresBridgeRestart ? await bridgeManager.restart(next) : bridgeManager.getStatus();
    broadcast("bridge:status", status);
    return next;
  });
  ipcMain.handle("oauth:start", () => { throw new Error("不再支持 GitHub Copilot 登录；开启开关可使用 Cloud。"); });
  ipcMain.handle("oauth:cancel", () => {});
  ipcMain.handle("oauth:open-verification", () => { throw new Error("不再提供 GitHub Copilot 登录入口。"); });


  const policyTimer = setInterval(() => {void cloudFoundation.syncPolicy().then(async status=>{if(status){broadcast("cloud:status",status);if(['SIGNED_OUT','DEVICE_REVOKED','ACCOUNT_LOCKED'].includes(status.authState)){if(bridgeManager.getStatus().state==='ready'){broadcast('bridge:status',await bridgeManager.stop());broadcast('bridge:models',[]);refreshTray();}}else await recoverCloudBridge();}}).catch(()=>undefined);},5000);
  let modelSyncInFlight=false;
  const modelTimer=setInterval(()=>{
    if(modelSyncInFlight||bridgeManager.getStatus().state!=="ready")return;
    modelSyncInFlight=true;
    void bridgeManager.models().then(async models=>{
      if(bridgeManager.getStatus().state==="ready")broadcast("bridge:models",models);
      const synced=await syncModelCatalog(modelCatalogPath,models);
      const current=await settingsStore.read();
      const selected=cloudActivationModel(models,current.backendModel);
      if (!selected) {
        if ((await profileStore.getStatus()).activeProfile === "bridge")
          broadcast("profile:status",await profileStore.activate("original"));
        return;
      }
      const ensured=await profileStore.reconcile(selected);
      if(ensured.changed)broadcast("profile:status",ensured.status);
      if(synced.changed&&(await profileStore.getStatus()).activeProfile==="bridge"){
        broadcast("profile:status",await profileStore.markRestartRequired());
        broadcast("catalog:updated",{restartRequired:true,count:synced.count});
      }
    }).catch(error=>{
      const code=error&&typeof error==="object"&&"code" in error?String(error.code):"";
      if(["MODEL_NOT_ALLOWED","SUBSCRIPTION_REQUIRED","SUBSCRIPTION_EXPIRED","ACCOUNT_DISABLED","DEVICE_REVOKED"].includes(code))broadcast("bridge:models",[]);
    }).finally(()=>{modelSyncInFlight=false;});
  },5000);
  modelTimer.unref();
  app.once("before-quit",()=>clearInterval(modelTimer));
  // Report the last measured transport route per device so the admin console can show direct/relay + latency.
  let lastRouteReported = "", lastRouteAt = 0;
  const routeTimer = setInterval(() => {
    const status = directBridge?.status();
    if (!status || !cloudClient.getCachedUserId()) return;
    const ready = status.phase === "ready" && status.mode !== "https";
    const route = ready
      ? { mode: status.mode as "direct" | "relay", latencyMs: status.latency ?? 0, measuredAt: status.checked || Date.now() }
      : { mode: "https" as const, latencyMs: null, measuredAt: Date.now() };
    const signature = `${route.mode}:${route.latencyMs}:${ready ? Math.floor(route.measuredAt / 30000) : 0}`;
    if (signature === lastRouteReported && Date.now() - lastRouteAt < 60_000) return;
    lastRouteReported = signature; lastRouteAt = Date.now();
    void cloudClient.reportNetworkRoute(route).catch(() => { lastRouteReported = ""; });
  }, 15000);
  routeTimer.unref();
  app.once("before-quit", () => clearInterval(routeTimer));
  policyTimer.unref();
  app.once("before-quit",()=>clearInterval(policyTimer));
  ensureTray();
  failureFeedback.start();
  app.once("before-quit",event=>{
    event.preventDefault();
    // Only await bounded local file work, never a pending network upload.
    void failureFeedback.close().finally(()=>app.quit());
  });
  if (process.argv.includes('--autostart')) checkUpdatesOnOpen();
  if (!process.argv.includes("--autostart")) {
    createWindow();
  }
  void profileStore.getStatus().then(async (status) => {
    // Startup repair already ran before launcher setup. The regular poll refreshes
    // live grants once the gateway is ready, without racing a manual switch.
    broadcast("profile:status", status);
  }).catch(error => logDiagnostic(`Bridge profile refresh failed: ${error instanceof Error ? error.message : String(error)}`));
  if (settings.autoBridgeStart&&!legacyRestoreFailed) {
    void startBridge().catch(error=>logDiagnostic(`Bridge startup failed: ${error instanceof Error?error.name:"UnknownError"}`));
  }
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("second-instance", () => {
  focusMainWindow();
});

app.on("before-quit", () => {
  directBridge?.stop();
  logDiagnostic("Bridge before-quit");
  isQuitting = true;
});

app.on("window-all-closed", () => {
  if (!isQuitting && tray && currentSettings?.minimizeToTray !== false) {
    logDiagnostic("Bridge has no windows; keeping tray and gateway running");
    return;
  }
  if (process.platform !== "darwin") app.quit();
});
