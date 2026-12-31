import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const output = "resources/ios-tools";
await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(tmpdir(), "bridge-ios-tools-"));
async function unpack(url, digest, folder) {
  const zip = join(staging, folder + ".zip");
  execFileSync(process.platform === "win32" ? "curl.exe" : "curl", [
    "-fsSL",
    "--retry",
    "2",
    "--max-time",
    "120",
    url,
    "-o",
    zip,
  ]);
  if (
    createHash("sha256")
      .update(await readFile(zip))
      .digest("hex") !== digest
  )
    throw new Error("iOS tool checksum mismatch: " + folder);
  const destination = join(staging, folder);
  await mkdir(destination);
  if (process.platform === "win32") execFileSync("tar.exe", ["-xf", zip, "-C", destination]);
  else execFileSync("unzip", ["-q", zip, "-d", destination]);
  return destination;
}
try {
  const ios = await unpack(
    "https://github.com/danielpaulus/go-ios/releases/download/v1.3.2/go-ios-win.zip",
    "939c6bcaafed183a92afb9f79cc11b1f935fa6389bfc94d3902e3f52c4dff3fe",
    "ios",
  );
  const roam = await unpack(
    "https://github.com/mh-mobile/RoamRun/releases/download/v0.15.0/roamrunctl-windows-x86_64.zip",
    "86ea8cd6b7abf7bf087baa9bc7c8adece3b80547dd03a61dfbfe1cb393a6e05f",
    "roam",
  );
  await copyFile(join(ios, "ios.exe"), join(output, "ios.exe"));
  for (const file of ["roamrunctl.exe", "LICENSE", "THIRD-PARTY-LICENSES.txt"])
    await copyFile(join(roam, "roamrunctl-windows-x86_64", file), join(output, file));
} finally {
  await rm(staging, { recursive: true, force: true });
}
