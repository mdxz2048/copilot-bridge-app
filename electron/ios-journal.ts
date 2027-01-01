import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { HttpCloudClient } from "./cloud/http-cloud-client.js";

type Entry = {
  id: string;
  trace: string;
  owner: string;
  application?: string;
  at: string;
  operation: string;
  step: string;
  result: string;
  detail: string;
  version: string;
};

export function failureCode(error: unknown) {
  const e = error as { code?: unknown; message?: string; killed?: boolean };
  if (e?.killed) return "TIMEOUT";
  if (typeof e?.code === "number") return "EXIT_" + e.code;
  if (typeof e?.code === "string" && /^(?:[A-Z_]{2,48}|EXIT_-?\d{1,12})$/.test(e.code)) return e.code;
  const text = e?.message ?? "";
  if (text.includes("校验")) return "CHECKSUM";
  if (text.includes("签名")) return "SIGNATURE";
  if (text.includes("所选")) return "DEVICE_MISMATCH";
  if (text.includes("信任")) return "USB_TRUST";
  if (text.includes("配对")) return "PAIRING";
  if (text.includes("登录")) return "SESSION";
  return error instanceof SyntaxError ? "INVALID_JSON" : "FAILED";
}

export class IosJournal {
  private cloud: HttpCloudClient;
  private path: string;
  private version: string;
  private pending: Entry[] = [];
  private uploading = false;
  private trace = "";
  private operation = "";
  private owner = "";
  private application?: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  warning = "";

  constructor(cloud: HttpCloudClient, path: string, version: string) {
    this.cloud = cloud;
    this.path = path;
    this.version = version;
    try {
      if (existsSync(path)) this.pending = JSON.parse(readFileSync(path, "utf8"));
      if (!Array.isArray(this.pending)) throw new Error();
    } catch {
      this.pending = [];
      this.warning = "无法读取待上传的内测日志。";
    }
  }
  start(operation: string, application?: string) {
    this.owner = this.cloud.getCachedUserId() ?? "";
    this.operation = operation;
    this.application = application;
    this.trace = randomUUID();
    this.event("operation", "start");
  }
  bind(application: string) {
    this.application = application;
  }
  private persist() {
    try {
      writeFileSync(this.path + ".tmp", JSON.stringify(this.pending), { mode: 0o600 });
      renameSync(this.path + ".tmp", this.path);
    } catch {
      this.warning = "无法保存待上传的内测日志。";
    }
  }
  event(step: string, result: string, detail = "") {
    if (!this.owner || !this.trace) return;
    this.pending.push({
      id: randomUUID(),
      trace: this.trace,
      owner: this.owner,
      application: this.application,
      at: new Date().toISOString(),
      operation: this.operation,
      step,
      result,
      detail,
      version: this.version,
    });
    this.persist();
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, 300);
      this.timer.unref();
    }
  }
  async flush() {
    if (this.uploading || !this.pending.length) return;
    this.uploading = true;
    try {
      const owner = this.cloud.getCachedUserId();
      const batch = this.pending.filter((e) => e.owner === owner).slice(0, 80);
      if (!batch.length) return;
      await this.cloud.iosLogs(batch);
      const sent = new Set(batch.map((e) => e.id));
      this.pending = this.pending.filter((e) => !sent.has(e.id));
      this.persist();
    } catch {
      /* Keep the batch on disk until the next signed-in retry. */
    } finally {
      this.uploading = false;
    }
  }
}
