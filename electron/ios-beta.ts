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
  alias: z
    .string()
    .regex(/^bridge-[a-f0-9-]+$/)
    .optional(),
  auto: z.boolean(),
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
  kind: z.enum(["scan", "apply", "check", "usb", "pair", "wireless", "auto", "forget"]),
  id: z.uuid().optional(),
  node: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{0,252}$/i)
    .optional(),
});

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
  private owner: string | null = null;
  private abort = new AbortController();
  private timer: ReturnType<typeof setInterval>;
  private pendingUsb?: { owner: string; id: string; until: number };
  private nextWireless = 0;

  private logs: IosJournal;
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
      message: this.owner === owner ? [this.message, this.logs.warning].filter(Boolean).join(" ") : "",
      phones: this.phones
        .filter((p) => p.owner === owner)
        .map((p) => ({
          id: p.id,
          model: p.model,
          suffix: p.udid.slice(-6),
          os: p.os,
          paired: !!p.alias,
          auto: p.auto,
          version: p.installed?.version,
          expiresAt: p.installed?.expiresAt,
        })),
    };
  }

  async nearby(): Promise<string[]> {
    const path = join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe");
    const result = await new Promise<string>((resolve) => {
      execFile(path, ["status", "--json"], { windowsHide: true, timeout: 6000 }, (err, out) =>
        resolve(err ? "{}" : out),
      );
    });
    const peers = z.object({ Peer: z.record(z.string(), z.unknown()).nullish() }).parse(JSON.parse(result));
    const names: string[] = [];
    for (const raw of Object.values(peers.Peer ?? {})) {
      const peer = z.object({ OS: z.string(), Online: z.boolean(), DNSName: z.string() }).safeParse(raw);
      if (peer.success && peer.data.Online && peer.data.OS.toLowerCase() === "ios")
        names.push(peer.data.DNSName.split(".")[0]);
    }
    return names;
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

  private run(tool: "ios" | "roamrunctl", args: string[], failure: string, timeout = 30000): Promise<string> {
    return new Promise((resolve, reject) => {
      const step = tool + "." + args[0];
      this.logs.event(step, "start");
      const command = execFile(
        join(this.tools, tool + ".exe"),
        args,
        {
          windowsHide: true,
          timeout,
          signal: this.abort.signal,
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, out, stderr) => {
          const reason = /DeveloperMode/i.test(stderr)
            ? "DEVELOPER_MODE"
            : /provision|verification|signature/i.test(stderr)
              ? "SIGNATURE"
              : /locked|passcode/i.test(stderr)
                ? "LOCKED"
                : /trust|pairingdialog/i.test(stderr)
                  ? "USB_TRUST"
                  : /relay|direct connection/i.test(stderr)
                    ? "NETWORK_DIRECT"
                    : /timed out|timeout/i.test(stderr)
                      ? "TIMEOUT"
                      : failureCode(error);
          this.logs.event(step, error ? "error" : "ok", error ? reason : "");
          error
            ? reject(
                new Error(
                  (error as NodeJS.ErrnoException).code === "ENOENT"
                    ? "安装工具缺失，请重新安装 Windows Bridge。"
                    : failure,
                ),
              )
            : resolve(out);
        },
      );
      if (args[0] === "pair" && tool === "roamrunctl") {
        let tail = "";
        command.stderr?.on("data", (chunk) => {
          tail = (tail + chunk).slice(-1024);
          const code = [...tail.matchAll(/Code: (\d{6})/g)].at(-1)?.[1];
          if (code) this.message = "在 iPhone 输入配对码 " + code;
        });
      }
    });
  }

  private async usb() {
    const hint = "请安装 Apple Devices，用 USB 连接一台 iPhone，解锁并点击信任后重试。";
    const list = async () => JSON.parse(await this.run("ios", ["list", "--details"], hint));
    let result;
    try {
      result = await list();
    } catch {
      const raw = JSON.parse(await this.run("ios", ["list"], hint));
      const ids = udid.array().length(1).safeParse(raw.deviceList);
      if (!ids.success) throw new Error(hint);
      await this.run("ios", ["pair", "--udid=" + ids.data[0]], hint, 90000);
      result = await list();
    }
    const rows = z
      .array(
        z.object({
          Udid: udid,
          ConnectionType: z.string(),
          ProductType: z.string(),
          ProductVersion: z.string(),
        }),
      )
      .parse(result.deviceList)
      .filter((d) => d.ConnectionType === "USB");
    if (rows.length !== 1 || !rows[0].ProductType.startsWith("iPhone")) throw new Error(hint);
    const row = rows[0];
    if (parseInt(row.ProductVersion) < 17) throw new Error("需要 iOS 17 或以上。");
    return { udid: row.Udid, model: row.ProductType, os: row.ProductVersion };
  }

  private assertOwner() {
    if (!this.owner || this.owner !== this.cloud.getCachedUserId()) throw new Error("请先登录 Bridge 账号。");
  }

  private async install(
    phone: Phone,
    mode: "check" | "usb" | "wireless",
    background = false,
    initial = false,
  ) {
    this.message = "正在检查设备授权和版本…";
    this.logs.event("eligibility", "start");
    const { state, release } = await this.cloud.iosRelease(phone.id, false);
    this.logs.event("eligibility", state, release?.version ?? "");
    if (!release && initial && (state === "pending" || state === "signing")) {
      this.pendingUsb ??= { id: phone.id, owner: phone.owner, until: Date.now() + 30 * 60_000 };
      this.message = "等待审批和签名。请保持 USB 连接，30 分钟内就绪将自动安装。";
      return;
    }
    if (this.pendingUsb?.id === phone.id && mode === "usb") this.pendingUsb = undefined;
    if (!release) {
      this.message = {
        pending: "申请已提交，等待审批。",
        signing: "已批准，等待有效签名包。",
        revoked: "设备授权已停用。",
        ready: "版本信息缺失。",
      }[state];
      return;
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
    if (mode === "wireless" && !phone.alias) throw new Error("请先完成无线配对。");
    if (mode === "usb" && (await this.usb()).udid !== phone.udid) throw new Error("请连接所选 iPhone。");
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
      if (mode === "usb")
        await this.run(
          "ios",
          ["install", "--udid=" + phone.udid, "--path=" + path],
          "USB 安装失败，请检查设备信任和签名。",
          240000,
        );
      else
        await this.run(
          "roamrunctl",
          ["install", phone.alias!, path],
          "无线安装失败，请检查 Wi-Fi、Tailscale、配对和签名。",
          240000,
        );
      phone.installed = phoneSchema.shape.installed.parse(download);
      await this.save();
      this.message = "安装命令成功，请在手机打开 Bridge，按系统提示信任开发者并开启开发者模式。";
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async tick() {
    void this.logs.flush();
    if (this.busy) return;
    if (
      this.pendingUsb &&
      (this.pendingUsb.until < Date.now() || this.pendingUsb.owner !== this.cloud.getCachedUserId())
    ) {
      this.pendingUsb = undefined;
      this.message = "自动等待已结束，可重新点击 USB 安装。";
    }
    if (!this.cloud.getCachedUserId() || (!this.pendingUsb && this.nextWireless > Date.now())) return;
    this.busy = true;
    this.owner = this.cloud.getCachedUserId();
    try {
      await this.load();
      if (this.pendingUsb) {
        const waiting = this.phones.find((p) => p.owner === this.owner && p.id === this.pendingUsb?.id);
        if (waiting) {
          this.logs.start("wait", waiting.id);
          try {
            await this.install(waiting, "usb", false, true);
            this.logs.event("operation", "ok");
          } catch (error) {
            this.logs.event("operation", "error", failureCode(error));
            this.message = "首装尚未完成，请检查 USB 连接并重试。";
          }
        }
      }
      if (this.nextWireless > Date.now()) return;
      this.nextWireless = Date.now() + 15 * 60_000;
      for (const phone of this.phones) {
        if (phone.owner !== this.owner || !phone.auto || !phone.alias) continue;
        this.assertOwner();
        this.logs.start("scheduled", phone.id);
        try {
          await this.install(phone, "wireless", true);
          this.logs.event("operation", "ok");
        } catch (error) {
          this.logs.event("operation", "error", failureCode(error));
          this.message = "自动更新未完成，稍后重试。";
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
    this.owner = this.cloud.getCachedUserId();
    try {
      const { kind, id, node } = actions.parse(input);
      this.logs.start(kind, id);
      this.assertOwner();
      await this.load();
      if (kind === "scan" || kind === "apply") {
        this.message = "请解锁 USB 连接的 iPhone 并确认信任…";
        const device = await this.usb();
        this.assertOwner();
        if (kind === "scan") {
          this.message = device.model + " · iOS " + device.os + " · " + device.udid.slice(-6);
        } else {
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
          await this.save();
          this.pendingUsb = undefined;
          await this.install(phone, "usb", false, true);
        }
      } else {
        const phone = this.phones.find((p) => p.id === id && p.owner === this.owner);
        if (!phone) throw new Error("请先通过 USB 添加设备。");
        if (kind === "pair") {
          if (!node || parseInt(phone.os) < 27 || phone.alias || !phone.installed)
            throw new Error("请先完成 USB 安装，确认 iOS 27 及以上并选择 Tailscale 节点。");
          const alias = "bridge-" + randomUUID();
          this.message = "在手机开发者模式中选择这台电脑，等待配对码…";
          await this.run(
            "roamrunctl",
            ["pair", "control", "--to", node, "--as", alias],
            "配对失败，请确认同一 Wi-Fi、Tailscale IPv4 直连和开发者模式。",
            450000,
          );
          phone.alias = alias;
          this.message = "无线配对已完成。";
        } else if (kind === "forget" && phone.alias) {
          await this.run("roamrunctl", ["devices", "remove", phone.alias], "移除失败，请检查本机配对记录。");
          delete phone.alias;
          phone.auto = false;
          this.message = "本机已移除，请同时在 iPhone 开发者模式中移除此电脑。";
        } else if (kind === "auto" && phone.alias) {
          phone.auto = !phone.auto;
          this.message = phone.auto ? "Bridge 运行期间每 15 分钟检查更新。" : "自动更新已关闭。";
        } else if (kind === "usb" || kind === "check" || kind === "wireless") {
          await this.install(phone, kind);
        } else throw new Error("请先配对。");
        await this.save();
      }
      this.logs.event("operation", "ok");
    } catch (error) {
      this.logs.event("operation", "error", failureCode(error));
      this.message =
        error instanceof Error && error.constructor === Error
          ? error.message
          : "操作失败，请检查登录状态、Cloud 服务与设备连接。";
    } finally {
      this.busy = false;
    }
    return this.status();
  }
}
