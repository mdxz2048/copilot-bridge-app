import {mkdir, mkdtemp, open, readdir, realpath, rename, stat, unlink} from "node:fs/promises";
import {basename, dirname, extname, join, relative, resolve, sep} from "node:path";

const chunkSize = 512 * 1024;
const maximum = 100 * 1024 * 1024;
const formats = /^\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|odt|ods|odp|png|jpe?g|webp|gif|heic|bmp|mp3|wav|m4a|aac|ogg|flac|mp4|mov|m4v|webm|avi|mkv|zip)$/i;
const safeName = (name: string) => name.length > 0 && name.length <= 160 &&
  !/^[. ]|[. ]$|[<>:"/\\|?*\x00-\x1f]|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name);

export type FileCommand =
  | {kind: "files"; folder: string}
  | {kind: "download"; path: string; offset: number; stamp: number}
  | {kind: "upload"; uploadId: string; name: string; offset: number; size: number; data: string};

async function checkedPath(root: string, path: string) {
  const parts = path ? path.split("/") : [];
  if (!parts.every(safeName)) throw Error("文件路径无效。");
  const target = join(root, ...parts);
  if (relative(target, await realpath(target)) !== "") throw Error("不支持链接目录。");
  return target;
}

type Upload = {root: string; file: string; size: number; offset: number; timer: NodeJS.Timeout};
const uploads = new Map<string, Upload>();
const writing = new Set<string>();

async function upload(root: string, cmd: Extract<FileCommand, {kind:"upload"}>) {
  if (!safeName(cmd.name) || !formats.test(extname(cmd.name))) throw Error("不支持此文件名或格式。");
  const bytes = Buffer.from(cmd.data, "base64");
  if (cmd.size > maximum || bytes.length !== Math.min(chunkSize, cmd.size - cmd.offset) || !bytes.length)
    throw Error("附件分片大小无效。");
  let entry = uploads.get(cmd.uploadId);
  if (!entry) {
    if (cmd.offset || uploads.size >= 8) throw Error("上传已过期或任务过多，请重试。");
    const base = join(root, "Bridge Files");
    await mkdir(base).catch(error => {if (error.code !== "EEXIST") throw error;});
    await checkedPath(root, "Bridge Files");
    const folder = await mkdtemp(join(base, "upload-"));
    const file = join(folder, cmd.name);
    const timer = setTimeout(() => {
      uploads.delete(cmd.uploadId);
      void unlink(file + ".part").catch(() => {});
    }, 15 * 60_000);
    timer.unref();
    entry = {root, file, size: cmd.size, offset: 0, timer};
    uploads.set(cmd.uploadId, entry);
  }
  if (entry.root !== root || basename(entry.file) !== cmd.name || entry.size !== cmd.size || entry.offset !== cmd.offset)
    throw Error("上传进度已变化，请重试。");
  const path = relative(root, entry.file).split(sep).join("/");
  await checkedPath(root, dirname(path).split(sep).join("/"));
  const partial = entry.file + ".part";
  if (cmd.offset) await checkedPath(root, path + ".part");
  const handle = await open(partial, cmd.offset ? "r+" : "wx");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== cmd.offset) throw Error("上传文件已变化。");
    const {bytesWritten} = await handle.write(bytes, 0, bytes.length, cmd.offset);
    if (bytesWritten !== bytes.length) throw Error("写入附件失败。");
  } finally {await handle.close();}
  entry.timer.refresh();
  entry.offset += bytes.length;
  if (entry.offset < cmd.size) return {offset: entry.offset};
  await rename(partial, entry.file);
  clearTimeout(entry.timer);
  uploads.delete(cmd.uploadId);
  return {offset: entry.offset, path};
}

export async function fileCommand(root: string, command: FileCommand) {
  if (command.kind === "upload") {
    if (writing.has(command.uploadId)) throw Error("文件正在写入。");
    writing.add(command.uploadId);
    try {return await upload(root, command);}
    finally {writing.delete(command.uploadId);}
  }
  if (command.kind === "files") {
    const folder = await checkedPath(root, command.folder);
    const entries = await readdir(folder, {withFileTypes: true});
    const visible = entries.filter(item => safeName(item.name) &&
      (item.isDirectory() || (item.isFile() && formats.test(extname(item.name)))));
    return visible.slice(0, 500).map(item => ({name: item.name, directory: item.isDirectory()}));
  }
  if (!formats.test(extname(command.path))) throw Error("不支持此文件格式。");
  const path = await checkedPath(root, command.path);
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maximum) throw Error("仅支持 100 MB 以内的普通文件。");
    if (command.offset > info.size || (command.offset && command.stamp !== info.mtimeMs)) throw Error("文件已变化，请重新下载。");
    const buffer = Buffer.alloc(Math.min(chunkSize, info.size - command.offset));
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, command.offset);
    if (bytesRead !== buffer.length) throw Error("读取文件失败。");
    return {size: info.size, stamp: info.mtimeMs, data: buffer.toString("base64")};
  } finally {await handle.close();}
}

export async function attachmentInput(root: string, path: string) {
  if (!/^Bridge Files\/upload-[a-zA-Z0-9]{6}\/[^/]+$/.test(path) || !formats.test(extname(path)))
    throw Error("附件路径无效。");
  const file = await checkedPath(root, path);
  const info = await stat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > maximum) throw Error("附件不可用。");
  return /\.(jpe?g|png|webp|gif)$/i.test(file) ? [{type:"localImage", path:file}] : [];
}

export function projectReference(root: string, path: string) {
  const local = relative(root, resolve(root, path)).split(sep).join("/");
  return local.split("/").every(safeName) && formats.test(extname(local)) ? local : undefined;
}
