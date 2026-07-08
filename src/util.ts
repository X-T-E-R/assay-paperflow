import { createHash } from "node:crypto";
import path from "node:path";

export function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+/g, "/");
}

export function relativePosix(targetPath: string, root: string): string {
  return toPosixPath(path.relative(root, targetPath));
}

export function slugify(value: string, fallback = "item"): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug || fallback;
}

export function today(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function nowIso(now = new Date()): string {
  return now.toISOString();
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}
