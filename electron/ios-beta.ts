import { prepareWindows, windowsConnectionHint, windowsUsbIds } from "./ios-windows.js";
import { IosJournal, failureCode } from "./ios-journal.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { HttpCloudClient } from "./cloud/http-cloud-client.js";

const udid = z.string().regex(/^(?:[a-f0-9]{8}-[a-f0-9]{16}|[a-f0-9]{40})$/i);
const phoneSchema = z.object({
  owner: z.uuid(),
  id: z.uuid(),
  udid,
  model: z.string(),
  os: z.string(),
  auto: z.boolean(),
  awaitingInstall: z.boolean().optional(),
  installed: z
    .object({
      team: z.string(),
      bundle: z.string(),
      build: z.int(),
      version: z.string(),
      sha256: z.string(),
      expiresAt: z.string(),
    })
    .optional(),
});
type Phone = z.infer<typeof phoneSchema>;
type Release = NonNullable<Awaited<ReturnType<HttpCloudClient["iosRelease"]>>["release"]>;
const actions = z.object({
  kind: z.enum(["scan", "apply", "check", "update", "usb", "wireless", "auto"]),
  id: z.uuid().optional(),
  token: z.uuid().optional(),
});

const usbHints: Record<string, string> = {
  USB_SERVICE: "无法连接 Apple 设备服务。请退出 Apple 设备应用，重新连接手机后重试。",
  USB_PROTOCOL: "Apple 设备服务没有返回有效的设备列表。请重连手机后重试。",
  USB_TRUST: "请解锁 iPhone，在手机上确认信任此电脑后重试。",
  LOCKED: "请解锁 iPhone 并保持亮屏。",
  USB_DETAILS: "已识别设备，但读取机型和系统版本失败。",
  USB_NONE: "未发现通过 USB 连接的 iPhone。请检查数据线以及 Apple 设备中的连接状态。",
  USB_MULTIPLE: "检测到多台设备。请仅保留要安装的 iPhone。",
  USB_FORMAT: "无法解析 Apple 设备信息，请将错误码提供给管理员。",
  USB_ARGUMENTS: "内置检测工具不支持当前参数，请更新 Bridge。",
  USB_PROXY: "内置检测工具读取代理设置失败。",
  ENOENT: "安装工具缺失，请重新安装 Windows Bridge。",
  EACCES: "Windows 拒绝运行内置检测工具。",
  TIMEOUT: "等待设备响应超时，请解锁 iPhone 后重试。",
};

function usbError(code: string, message = usbHints[code] ?? "内置工具读取 USB 设备失败。") {
  return Object.assign(new Error(message), { code });
}

export function toolFailure(error: unknown, output: string) {
  if (/ECONNREFUSED|actively refused|connectex|127\.0\.0\.1:27015|wsarefused/i.test(output))
    return "USB_SERVICE";
  if (/provision|verification|signature/i.test(output)) return "SIGNATURE";
  if (/developer.?mode/i.test(output)) return "DEVELOPER_MODE";
  if (/device.?locked|passwordprotected|passcode/i.test(output)) return "LOCKED";
  if (/trust|pairingdialog|invalidhostid|pairingdenied/i.test(output)) return "USB_TRUST";
  if (/relay|direct connection/i.test(output)) return "NETWORK_DIRECT";
  if (/timed out|timeout/i.test(output)) return "TIMEOUT";
  if (/parse proxy/i.test(output)) return "USB_PROXY";
  if (/failed parsing args|usage:|unknown flag/i.test(output)) return "USB_ARGUMENTS";
  if (/failed getting values/i.test(output)) return "USB_DETAILS";
  if (/usbmux|failed getting device.?list/i.test(output)) return "USB_PROTOCOL";
  return failureCode(error);
}

export function validatePackage(release: Release, phone: Phone) {
  const old = phone.installed;
  if (old && (old.team !== release.team || old.bundle !== release.bundle || old.build > release.build))
    throw new Error("签名身份已变更或版本过旧，请联系管理员。");
  if (Date.parse(release.expiresAt) <= Date.now()) throw new Error("签名已过期，请等待重新签发。");
  const bytes = Buffer.from(release.ipa ?? "", "base64");
  if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== release.sha256)
    throw new Error("安装包校验失败，请重试。");
  return bytes;
}

export class IosBeta {
  private cloud: HttpCloudClient;
  private tools: string;
  private file: string;
  private phones: Phone[] = [];
  private busy = false;
  private message = "";
  private failure = "";
  private finishedAt = 0;
  private owner: string | null = null;
  private abort = new AbortController();
  private timer: ReturnType<typeof setInterval>;
  private detected?: { owner: string; udid: string; token: string; model: string; os: string };
  private routes = new Map<string, string>();
  private environment = "";
  private environmentOwner: string | null = null;
  private observed = new Map<string, string>();
  private releases = new Map<string, { state: string; version?: string }>();
  private wifiReady = new Set<string>();
  private nextCheck = 0;
  private checkedOwner: string | null = null;
  private discovery?: Promise<void>;
  private nextDriverCheck = 0;
  private driverHint = process.platform === "win32" ? windowsConnectionHint : undefined;

  private logs: IosJournal;
  private usbIds = process.platform === "win32" ? windowsUsbIds : undefined;
  private prepare = process.platform === "win32" ? prepareWindows : undefined;
  constructor(cloud: HttpCloudClient, tools: string, file: string, version = "dev") {
    this.logs = new IosJournal(cloud, file + ".events", version);
    this.cloud = cloud;
    this.tools = tools;
    this.file = file;
    this.busy = true;
    void this.load()
      .catch(() => {
        this.message = "无法读取 iPhone 记录。";
      })
      .finally(() => {
        this.busy = false;
        void this.tick();
      });
    this.timer = setInterval(() => void this.tick(), 30_000);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    this.abort.abort();
  }

  status() {
    const owner = this.cloud.getCachedUserId();
    return {
      busy: this.busy,
      failure: this.owner === owner ? this.failure : "",
      finishedAt: this.owner === owner ? this.finishedAt : 0,
      message: this.owner === owner ? [this.message, this.logs.warning].filter(Boolean).join(" ") : "",
      environment: this.environmentOwner === owner ? this.environment : "",
      detected:
        this.detected?.owner === owner &&
        this.detected &&
        !this.phones.some((p) => p.owner === owner && p.udid.toUpperCase() === this.detected?.udid.toUpperCase())
          ? {
              token: this.detected.token,
              model: this.detected.model,
              os: this.detected.os,
              suffix: this.detected.udid.slice(-6),
            }
          : undefined,
      phones: this.phones
        .filter((p) => p.owner === owner)
        .map((p) => ({
          id: p.id,
          model: p.model,
          suffix: p.udid.slice(-6),
          os: p.os,
          connection: this.routes.get(p.udid.toUpperCase()),
          state: this.releases.get(p.id)?.state,
          latestVersion: this.releases.get(p.id)?.version,
          wifiReady: this.wifiReady.has(p.id),
          awaitingInstall: p.awaitingInstall,
          auto: p.auto,
          canAuto: !!p.installed,
          version: this.observed.has(p.id) ? this.observed.get(p.id) || undefined : p.installed?.version,
          expiresAt: p.installed?.expiresAt,
        })),
    };
  }

  async nearby() {
    const owner = this.cloud.getCachedUserId();
    if (this.busy || !owner) return;
    this.discovery ??= this.discover(owner).finally(() => { this.discovery = undefined; });
    await this.discovery;
  }

  private async discover(owner: string) {
    try {
      const rows = await this.devices(false, true);
      if (this.busy || this.cloud.getCachedUserId() !== owner) return;
      const usb = rows.filter((row) => row.ConnectionType === "USB" && parseInt(row.ProductVersion) >= 17);
      if (usb.length === 1) {
        const row = usb[0];
        if (this.detected?.owner !== owner || this.detected.udid !== row.Udid)
          this.detected = { owner, udid: row.Udid, token: randomUUID(), model: row.ProductType, os: row.ProductVersion };
        this.environment = "";
      } else this.detected = undefined;

      for (const phone of this.phones) {
        if (phone.owner !== owner) continue;
        if (this.routes.get(phone.udid.toUpperCase()) !== "Network" || !phone.installed) {
          this.wifiReady.delete(phone.id);
          continue;
        }
        try {
          const version = await this.readApp(phone.udid, phone.installed.bundle, true);
          if (this.busy || this.cloud.getCachedUserId() !== owner) return;
          this.observed.set(phone.id, version ?? "");
          this.wifiReady.add(phone.id);
        } catch {
          if (!this.busy) this.wifiReady.delete(phone.id);
        }
      }
    } catch {
      if (!this.busy) {
        this.routes.clear();
        this.wifiReady.clear();
        this.detected = undefined;
      }
    }
    if (!this.detected && this.driverHint && this.nextDriverCheck <= Date.now() && !this.busy) {
      this.nextDriverCheck = Date.now() + 60_000;
      const hint = await this.driverHint().catch(() => "");
      if (!this.busy && this.cloud.getCachedUserId() === owner) {
        this.environmentOwner = owner;
        this.environment = hint;
      }
    }
  }

  private async load() {
    try {
      this.phones = phoneSchema.array().parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("无法读取 iPhone 记录。");
      this.phones = [];
    }
  }

  private async save() {
    const temporary = this.file + ".tmp";
    await writeFile(temporary, JSON.stringify(this.phones), { mode: 0o600 });
    await rename(temporary, this.file);
  }

  private run(tool: "ios", args: string[], failure: string, timeout = 30000, quiet = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const step = args[0] === "apps" ? "ios.list" : tool + "." + args[0];
      if (!quiet) this.logs.event(step, "start");
      execFile(
        join(this.tools, tool + ".exe"),
        args,
        {
          windowsHide: true,
          timeout,
          signal: this.abort.signal,
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, out, stderr) => {
          if (!error) {
            if (!quiet) this.logs.event(step, "ok");
            resolve(out);
            return;
          }
          // Never forward command output, which may contain a UDID or pairing code.
          const reason = toolFailure(error, stderr + "\n" + out);
          if (!quiet) this.logs.event(step, "error", reason);
          reject(usbError(reason, usbHints[reason] ?? failure));
        },
      );
    });
  }

  private async devices(pair = false, quiet = false) {
    const hint = "go-ios 无法读取设备列表，请将错误码提供给管理员。";
    const list = async () =>
      JSON.parse(await this.run("ios", ["list", "--details"], hint, quiet ? 8000 : 30000, quiet));
    let result;
    try {
      result = await list();
    } catch (error) {
      if (!pair) throw error;
      const code = failureCode(error);
      if (["USB_SERVICE", "USB_PROXY", "TIMEOUT", "ENOENT", "EACCES", "LOCKED"].includes(code)) throw error;
      const raw = JSON.parse(await this.run("ios", ["list"], hint));
      const ids = udid.array().safeParse(raw?.deviceList);
      if (!ids.success) throw usbError("USB_FORMAT");
      if (!ids.data.length) throw usbError("USB_NONE");
      if (code === "USB_ARGUMENTS") throw error;
      const local = this.usbIds ? await this.usbIds() : [];
      const connected = ids.data.filter((id) => local.includes(id.replace(/-/g, "").toUpperCase()));
      if (!connected.length) throw usbError("USB_TRUST");
      if (new Set(connected).size !== 1) throw usbError("USB_MULTIPLE");
      this.message = "已识别手机，正在请求配对，请在 iPhone 上确认信任…";
      await this.run("ios", ["pair", "--udid=" + connected[0]], "USB 配对请求失败。", 90000);
      result = await list();
    }
    const parsed = z
      .array(
        z.object({
          Udid: udid,
          ConnectionType: z.string(),
          ProductType: z.string(),
          ProductVersion: z.string(),
        }),
      )
      .safeParse(result?.deviceList);
    if (!parsed.success) throw usbError("USB_FORMAT");
    const rows = parsed.data.filter(
      (d) => d.ProductType.startsWith("iPhone") && ["USB", "Network"].includes(d.ConnectionType),
    );
    this.routes.clear();
    // The pinned CLI selects the first usbmux entry for a UDID.
    for (const row of rows) {
      const key = row.Udid.toUpperCase();
      if (!this.routes.has(key)) this.routes.set(key, row.ConnectionType);
    }
    if (this.detected && this.routes.get(this.detected.udid.toUpperCase()) !== "USB") this.detected = undefined;
    return rows;
  }

  private async usb(pair = false) {
    const rows = (await this.devices(pair)).filter((d) => d.ConnectionType === "USB");
    if (!rows.length) throw usbError("USB_NONE");
    if (new Set(rows.map((row) => row.Udid.toUpperCase())).size > 1) throw usbError("USB_MULTIPLE");
    const row = rows[0];
    if (parseInt(row.ProductVersion) < 17) throw new Error("需要 iOS 17 或以上。");
    return { udid: row.Udid, model: row.ProductType, os: row.ProductVersion };
  }

  private async readApp(udid: string, bundle: string, quiet = false) {
    const apps = await this.run(
      "ios",
      ["apps", "--list", "--udid=" + udid],
      "无法读取手机上的 Bridge，请插线更新。",
      quiet ? 8000 : 30000,
      quiet,
    );
    const match = apps.split(/\r?\n/).find((line) => line.startsWith(bundle + " "));
    return match?.trim().split(/\s+/).at(-1);
  }

  private async requireDevice(phone: Phone, mode: "update" | "usb" | "wireless", bundle: string) {
    const rows = await this.devices();
    const matches = rows.filter((row) => row.Udid.toUpperCase() === phone.udid.toUpperCase());
    const device = matches[0];
    if (device?.ConnectionType === "USB") return { udid: device.Udid, mode: "usb" } as const;
    if (matches.some((row) => row.ConnectionType === "USB"))
      throw usbError("USB_ROUTE", "Apple 设备服务优先返回了无线连接。请暂时关闭手机 Wi-Fi 后用 USB 更新。");
    if (mode === "usb" || !phone.installed)
      throw usbError("DEVICE_MISMATCH", "请用 USB 连接所选 iPhone。");
    if (!device)
      throw usbError("WIFI_OFFLINE", "未找到所选 iPhone。请确认同一 Wi-Fi 和 Apple 无线同步，或插线更新。");
    const version = await this.readApp(device.Udid, bundle);
    this.wifiReady.add(phone.id);
    this.observed.set(phone.id, version ?? "");
    if (!version) throw usbError("USB_REQUIRED", "手机上没有对应的 Bridge，请插线重新安装。");
    return { udid: device.Udid, mode: "wireless" } as const;
  }

  private assertOwner() {
    if (!this.owner || this.owner !== this.cloud.getCachedUserId()) throw new Error("请先登录 Bridge 账号。");
  }

  private async checkRelease(phone: Phone) {
    this.logs.event("eligibility", "start");
    const { state, release } = await this.cloud.iosRelease(phone.id, false);
    this.assertOwner();
    this.releases.set(phone.id, { state, version: release?.version });
    if (state === "revoked" && phone.awaitingInstall) {
      phone.awaitingInstall = false;
      await this.save();
    }
    this.logs.event("eligibility", state, release?.version ?? "");
    return { state, release };
  }

  private async install(phone: Phone, mode: "check" | "update" | "usb" | "wireless", background = false) {
    this.message = "正在检查设备授权和版本…";
    const { state, release } = await this.checkRelease(phone);
    if (!release) {
      this.message = {
        pending: "申请已提交，等待审批。",
        signing: "等待有效签名包。首装请保持 USB 连接。",
        revoked: "设备授权已停用。",
        ready: "版本信息缺失。",
      }[state];
      return;
    }
    const connection = this.routes.get(phone.udid.toUpperCase());
    if (mode === "check" && connection) {
      try {
        const version = await this.readApp(phone.udid, release.bundle);
        this.observed.set(phone.id, version ?? "");
      } catch {
        this.logs.event("operation", "error", "INVENTORY_FAILED");
      }
    }
    const old = phone.installed;
    const same = old?.sha256 === release.sha256;
    if (
      mode === "check" ||
      (background &&
        (same ||
          (old &&
            old.build === release.build &&
            Date.parse(release.expiresAt) <= Date.parse(old.expiresAt)) ||
          (old && old.build === release.build && Date.parse(old.expiresAt) > Date.now() + 48 * 3600000)))
    ) {
      this.message =
        (same ? "上次已安装此签名包 " : "可安装 ") + release.version + " (" + release.build + ")";
      return;
    }
    await this.requireDevice(phone, mode, release.bundle);
    this.assertOwner();
    this.message = "正在下载并校验安装包…";
    this.logs.event("download", "start");
    const download = (await this.cloud.iosRelease(phone.id, true)).release;
    if (!download || download.sha256 !== release.sha256) throw new Error("授权或版本已改变，请重新检查。");
    this.logs.event("download", "ok");
    const bytes = validatePackage(download, phone);
    this.logs.event("verify", "ok", download.version);
    const dir = await mkdtemp(join(tmpdir(), "bridge-ios-"));
    try {
      const path = join(dir, "Bridge.ipa");
      await writeFile(path, bytes, { mode: 0o600 });
      this.assertOwner();
      this.message = "正在安装，请保持设备连接…";
      const target = await this.requireDevice(phone, mode, download.bundle);
      this.assertOwner();
      await this.run(
        "ios",
        ["install", "--udid=" + target.udid, "--path=" + path],
        target.mode === "usb" ? "USB 安装失败，请检查设备信任和签名。" : "无线更新失败，请插线更新。",
        240000,
      );
      this.observed.delete(phone.id);
      phone.installed = phoneSchema.shape.installed.parse(download);
      phone.awaitingInstall = false;
      await this.save();
      this.failure = "";
      this.finishedAt = Date.now();
      this.message = old
        ? "更新完成。"
        : "USB 首装完成。请打开 Bridge，按系统提示操作。设置 Wi-Fi 同步后可拔线验证。";
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async tick() {
    void this.logs.flush();
    const owner = this.cloud.getCachedUserId();
    if (this.busy || this.discovery || !owner) return;
    const phones = this.phones.filter((phone) => phone.owner === owner);
    const due = this.checkedOwner !== owner || this.nextCheck <= Date.now();
    if (!phones.some((phone) => phone.awaitingInstall) && (!due || !phones.length)) return;
    this.busy = true;
    this.owner = owner;
    if (due) {
      this.checkedOwner = owner;
      this.nextCheck = Date.now() + 15 * 60_000;
    }
    try {
      await this.devices(false, true).catch(() => this.routes.clear());
      for (const phone of phones) {
        this.assertOwner();
        const waiting = phone.awaitingInstall;
        if (!waiting && !due) continue;
        this.logs.start(waiting ? "wait" : "scheduled", phone.id);
        try {
          const connected = this.routes.get(phone.udid.toUpperCase());
          if (waiting && connected === "USB") await this.install(phone, "usb");
          else if (phone.auto && phone.installed && connected) await this.install(phone, "update", true);
          else await this.checkRelease(phone);
          this.logs.event("operation", "ok");
        } catch (error) {
          const code = failureCode(error);
          this.logs.event("operation", "error", code);
          if (waiting || phone.auto) {
            this.failure = code;
            this.finishedAt = Date.now();
            this.message = error instanceof Error && error.constructor === Error ? error.message : "自动更新未完成，稍后重试。";
          }
        }
      }
    } catch {
      this.message = "无法检查自动更新。";
    } finally {
      this.busy = false;
    }
  }

  async perform(input: unknown) {
    if (this.busy) return this.status();
    this.busy = true;
    this.failure = "";
    this.message = "";
    this.finishedAt = 0;
    this.owner = this.cloud.getCachedUserId();
    try {
      await this.discovery;
      const { kind, id, token } = actions.parse(input);
      this.logs.start(kind, id);
      this.assertOwner();
      await this.load();
      if (kind === "scan" || kind === "apply") {
        if (kind === "scan") {
          this.detected = undefined;
          this.environmentOwner = this.owner;
          this.environment = "";
          this.routes.clear();
          if (this.prepare) {
            try {
              this.environment = await this.prepare((code, message) => {
                this.message = message;
                this.logs.event("operation", "start", code);
              });
            } catch (error) {
              if (["APPLE_MISSING", "DRIVER_MISSING"].includes(failureCode(error))) throw error;
              this.environment = "无法检查 Windows 驱动，正在直接检测设备";
              this.logs.event("operation", "error", "PROBE_FAILED");
            }
          }
        }
        this.message = "请解锁 USB 连接的 iPhone 并确认信任…";
        const device = await this.usb(kind === "scan");
        this.assertOwner();
        if (kind === "scan") {
          this.detected = { ...device, owner: this.owner!, token: randomUUID() };
          let phone = this.phones.find((p) => p.owner === this.owner && p.udid.toUpperCase() === device.udid.toUpperCase());
          if (!phone) {
            const digest = createHash("sha256").update(device.udid.toUpperCase()).digest("hex");
            const known = await this.cloud.iosLookup(digest).catch(() => null);
            this.assertOwner();
            if (known?.id) {
              phone = { ...device, id: known.id, owner: this.owner!, auto: false };
              this.phones.push(phone);
              await this.save();
            }
          }
          if (phone) {
            Object.assign(phone, device);
            this.logs.bind(phone.id);
            await this.install(phone, "check");
          } else
            this.message =
              "检测成功 · " + device.model + " · iOS " + device.os + " · " + device.udid.slice(-6);
        } else {
          if (
            !token ||
            this.detected?.owner !== this.owner ||
            token !== this.detected?.token ||
            device.udid.toUpperCase() !== this.detected.udid.toUpperCase()
          )
            throw usbError("DEVICE_MISMATCH", "设备已变化，请重新检测 USB。");
          this.logs.event("application", "start");
          const application = await this.cloud.iosApply(device.udid);
          this.assertOwner();
          this.logs.bind(application.id);
          this.logs.event("application", "ok");
          let phone = this.phones.find((p) => p.id === application.id);
          if (!phone) {
            phone = { ...device, owner: this.owner!, id: application.id, auto: false };
            this.phones.push(phone);
          } else Object.assign(phone, device);
          if (!phone.installed) phone.awaitingInstall = true;
          await this.save();
          await this.install(phone, "usb");
        }
      } else {
        const phone = this.phones.find((p) => p.id === id && p.owner === this.owner);
        if (!phone) throw new Error("请先通过 USB 添加设备。");
        if (kind === "auto" && phone.installed) {
          phone.auto = !phone.auto;
          this.message = phone.auto ? "Bridge 运行期间每 15 分钟检查更新。" : "自动更新已关闭。";
        } else if (kind === "update" || kind === "usb" || kind === "check" || kind === "wireless") {
          if (kind !== "check" && !phone.installed && !phone.awaitingInstall) {
            await this.requireDevice(phone, "usb", "");
            phone.awaitingInstall = true;
            await this.save();
          }
          await this.install(phone, kind);
        } else throw new Error("请先通过 USB 安装。");
        await this.save();
      }
      this.logs.event("operation", "ok");
    } catch (error) {
      this.failure = failureCode(error);
      this.logs.event("operation", "error", this.failure);
      this.message =
        error instanceof Error && error.constructor === Error
          ? error.message
          : "操作失败，请检查登录状态、Cloud 服务与设备连接。";
    } finally {
      this.finishedAt = Date.now();
      this.busy = false;
    }
    return this.status();
  }
}
