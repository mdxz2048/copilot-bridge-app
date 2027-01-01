import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";

const probe = String.raw`
$ErrorActionPreference = 'Stop'
$app = Get-AppxPackage -Name AppleInc.AppleDevices
$devices = @(Get-CimInstance Win32_PnPEntity -Filter "Present = TRUE" | Where-Object { $_.DeviceID -like 'USB\VID_05AC&PID_12*' })
$drivers = @(Get-CimInstance Win32_PnPSignedDriver -Filter "DeviceClass = 'USB' OR DeviceClass = 'USBDEVICE'" | Where-Object { $_.DeviceID -in $devices.DeviceID -and $_.DriverProviderName -like 'Apple*' })
$socket = New-Object System.Net.Sockets.TcpClient
try { $null = $socket.ConnectAsync('127.0.0.1',27015).Wait(1000) } catch {}
$ready = $socket.Connected
$socket.Dispose()
@{app=[bool]$app; connected=[bool]$devices.Count; driver=[string]($drivers.DriverVersion | Select-Object -First 1); bad=[bool]($devices | Where-Object { $_.ConfigManagerErrorCode -in 10,18,28,31,39,52 }); service=$ready} | ConvertTo-Json -Compress
`;

const commands = {
  probe,
  usbIds: String.raw`
$ErrorActionPreference = 'Stop'
$devices = Get-CimInstance Win32_PnPEntity -Filter "Present = TRUE" | Where-Object { $_.DeviceID -like 'USB\VID_05AC&PID_12*' }
$ids = @($devices | ForEach-Object { ($_.DeviceID -split '\\')[-1] -replace '-', '' } | Where-Object { $_ -match '^(?:[A-Fa-f0-9]{24}|[A-Fa-f0-9]{40})$' })
ConvertTo-Json -InputObject $ids -Compress
`,
  store: "Start-Process 'ms-windows-store://pdp/?ProductId=9NP83LWLPZ9K'",
  install:
    "& winget.exe install --id 9NP83LWLPZ9K --source msstore --silent --disable-interactivity; exit $LASTEXITCODE",
  repair: String.raw`
$tool = Join-Path ([Environment]::SystemDirectory) 'pnputil.exe'
$p = Start-Process $tool -ArgumentList '/scan-devices' -Verb RunAs -Wait -PassThru -ErrorAction Stop
exit $p.ExitCode
`,
  update: "Start-Process 'ms-settings:windowsupdate'",
};

type Command = keyof typeof commands;
export async function windowsCommand(action: Command) {
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + commands[action];
  const path = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return (
    await promisify(execFile)(
      path,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      {
        windowsHide: true,
        timeout: action === "install" ? 150000 : 30000,
        encoding: "utf8",
      },
    )
  ).stdout;
}

async function readWindows(run = windowsCommand) {
  return JSON.parse(await run("probe")) as {
    app: boolean;
    connected: boolean;
    driver: string;
    bad: boolean;
    service: boolean;
  };
}

export async function windowsConnectionHint() {
  const state = await readWindows();
  if (state.bad) return "Apple USB 驱动异常，请点「检测 USB 与驱动」。";
  if (!state.app && !state.service) return "未检测到 Apple 设备服务，请点「检测 USB 与驱动」。";
  if (state.connected) return "已检测到 USB 手机。请解锁并确认信任，必要时点「检测 USB 与驱动」。";
  return "";
}

export async function prepareWindows(report: (code: string, message: string) => void, run = windowsCommand) {
  report("APPLE_PROBE", "正在检查 Apple 设备、USB 驱动和连接服务…");
  let state = await readWindows(run);
  if (!state.app && !state.service) {
    report("APPLE_INSTALL", "正在通过 Microsoft Store 安装 Apple 设备，请按系统提示确认…");
    try {
      await run("install");
    } catch {
      report("APPLE_INSTALL_FAILED", "正在检查安装结果…");
    }
    state = await readWindows(run);
    if (!state.app && !state.service) {
      await run("store").catch(() => {});
      throw Object.assign(new Error("请在 Microsoft Store 完成「Apple 设备」安装，打开后重新检测。"), {
        code: "APPLE_MISSING",
      });
    }
  }
  if (state.connected && (state.bad || (!state.driver && !state.service))) {
    report("DRIVER_SCAN", "正在请求 Windows 重新检测并安装匹配驱动，请确认系统授权…");
    try {
      await run("repair");
    } catch {
      report("DRIVER_SCAN_FAILED", "正在复查 USB 驱动…");
    }
    state = await readWindows(run);
    if (state.connected && (state.bad || (!state.driver && !state.service))) {
      await run("update").catch(() => {});
      throw Object.assign(
        new Error("Apple USB 驱动异常。请通过 Windows 更新检查可选驱动，重新插线后再检测。"),
        { code: "DRIVER_MISSING" },
      );
    }
  }
  report(state.service ? "APPLE_READY" : "SERVICE_UNAVAILABLE", "正在通过 Apple 服务识别 iPhone…");
  return [
    state.app ? "Apple 设备已安装" : "未检测到商店版 Apple 设备",
    state.connected ? (state.driver ? "Apple USB " + state.driver : "未确认驱动版本") : "未检测到 USB 手机",
    state.service ? "服务可达" : "服务未响应",
  ].join(" · ");
}

export async function windowsUsbIds() {
  const ids: string[] = JSON.parse(await windowsCommand("usbIds"));
  return ids.map((id) => id.toUpperCase());
}
