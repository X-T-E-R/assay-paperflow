import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

import { PaperflowError } from "./errors.js";
import { sha256, toPosixPath } from "./util.js";

export interface ExtractedEntry {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly binary: boolean;
  readonly binary_policy: "text" | "allowed-binary" | "review-binary";
  readonly executable: boolean;
}

interface ParsedZipEntry {
  compressedSize: number;
  dataOffset: number;
  method: number;
  path: string;
  uncompressedSize: number;
}

export const INTAKE_LIMITS = Object.freeze({
  maxEntries: 500,
  maxEntryBytes: 50 * 1024 * 1024,
  maxTotalBytes: 250 * 1024 * 1024,
});

export const BINARY_POLICY = Object.freeze({
  allowedBinaryExtensions: [
    ".arrow",
    ".bmp",
    ".db",
    ".docx",
    ".dta",
    ".feather",
    ".gif",
    ".h5",
    ".hdf5",
    ".jpeg",
    ".jpg",
    ".mat",
    ".npy",
    ".npz",
    ".ods",
    ".odt",
    ".parquet",
    ".pdf",
    ".png",
    ".pptx",
    ".rds",
    ".sav",
    ".sqlite",
    ".tif",
    ".tiff",
    ".webp",
    ".xlsx",
  ],
  deniedBinaryExtensions: [".com", ".dll", ".dylib", ".exe", ".jar", ".msi", ".scr", ".so"],
  executableTextExtensions: [
    ".bash",
    ".bat",
    ".cjs",
    ".cmd",
    ".fish",
    ".js",
    ".mjs",
    ".pl",
    ".ps1",
    ".py",
    ".rb",
    ".sh",
    ".zsh",
  ],
});

const ALLOWED_BINARY_EXTENSIONS = new Set(BINARY_POLICY.allowedBinaryExtensions);
const DENIED_BINARY_EXTENSIONS = new Set(BINARY_POLICY.deniedBinaryExtensions);
const EXECUTABLE_TEXT_EXTENSIONS = new Set(BINARY_POLICY.executableTextExtensions);
const BINARY_SCAN_BYTES = 4096;

export function resolveSafeChildPath(root: string, entryName: string): string {
  const normalizedEntry = toPosixPath(entryName);
  if (
    normalizedEntry.length === 0 ||
    normalizedEntry.startsWith("/") ||
    /^[a-z]:\//iu.test(normalizedEntry)
  ) {
    throw new PaperflowError("UNSAFE_PATH", `Unsafe archive path: ${entryName}`, { entryName });
  }

  const target = path.resolve(root, normalizedEntry);
  const relative = path.relative(path.resolve(root), target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PaperflowError("UNSAFE_PATH", `Unsafe archive path: ${entryName}`, { entryName });
  }
  return target;
}

export function classifyEntry(
  entryPath: string,
  data: Buffer,
): Pick<ExtractedEntry, "binary" | "binary_policy" | "executable"> {
  const extension = path.posix.extname(toPosixPath(entryPath)).toLowerCase();
  assertNoDeniedBinaryExtension(entryPath);

  const binary = ALLOWED_BINARY_EXTENSIONS.has(extension) || hasBinarySignature(data);
  const executable = isExecutablePath(entryPath);
  let binaryPolicy: ExtractedEntry["binary_policy"] = "text";
  if (binary && ALLOWED_BINARY_EXTENSIONS.has(extension)) {
    binaryPolicy = "allowed-binary";
  } else if (binary) {
    binaryPolicy = "review-binary";
  }
  return { binary, binary_policy: binaryPolicy, executable };
}

export function assertNoDeniedBinaryExtension(entryPath: string): void {
  const extension = path.posix.extname(toPosixPath(entryPath)).toLowerCase();
  if (!DENIED_BINARY_EXTENSIONS.has(extension)) {
    return;
  }
  throw new PaperflowError("UNSAFE_BINARY", `Denied executable binary in package: ${entryPath}`, {
    deniedExtensions: BINARY_POLICY.deniedBinaryExtensions,
    path: entryPath,
  });
}

function hasBinarySignature(data: Buffer): boolean {
  return data.subarray(0, BINARY_SCAN_BYTES).includes(0);
}

function isExecutablePath(entryPath: string): boolean {
  const lowerPath = toPosixPath(entryPath).toLowerCase();
  const extension = path.posix.extname(lowerPath);
  return (
    EXECUTABLE_TEXT_EXTENSIONS.has(extension) || /(^|\/)(configure|makefile)$/u.test(lowerPath)
  );
}

export async function safeExtractZip(
  zipPath: string,
  destination: string,
): Promise<ExtractedEntry[]> {
  const buffer = await readFile(zipPath);
  const entries = parseZipEntries(buffer);
  const destinationRoot = path.resolve(destination);
  validateParsedZipEntries(entries);

  for (const entry of entries) {
    resolveSafeChildPath(destinationRoot, entry.path);
  }

  const extracted: ExtractedEntry[] = [];
  let extractedBytes = 0;
  await mkdir(destinationRoot, { recursive: true });

  for (const entry of entries) {
    const target = resolveSafeChildPath(destinationRoot, entry.path);
    validateCompressedRange(buffer, entry);
    const compressed = buffer.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    const data = inflateZipEntry(entry, compressed);
    validateInflatedEntry(entry, data);
    extractedBytes += data.byteLength;
    if (extractedBytes > INTAKE_LIMITS.maxTotalBytes) {
      throw new PaperflowError(
        "ZIP_LIMIT_EXCEEDED",
        `Zip extraction exceeds maximum total size of ${INTAKE_LIMITS.maxTotalBytes} bytes`,
        { limit: INTAKE_LIMITS.maxTotalBytes, path: entry.path, totalBytes: extractedBytes },
      );
    }
    const classification = classifyEntry(entry.path, data);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
    extracted.push({
      ...classification,
      path: entry.path,
      sha256: sha256(data),
      size: data.byteLength,
    });
  }

  return extracted;
}

function validateParsedZipEntries(entries: ParsedZipEntry[]): void {
  if (entries.length > INTAKE_LIMITS.maxEntries) {
    throw new PaperflowError(
      "ZIP_LIMIT_EXCEEDED",
      `Zip contains too many files: ${entries.length} > ${INTAKE_LIMITS.maxEntries}`,
      { limit: INTAKE_LIMITS.maxEntries, totalFiles: entries.length },
    );
  }

  let declaredTotal = 0;
  for (const entry of entries) {
    if (entry.method !== 0 && entry.method !== 8) {
      throw new PaperflowError(
        "UNSUPPORTED_ZIP_ENTRY",
        `Unsupported zip compression method: ${entry.method}`,
        { method: entry.method, path: entry.path },
      );
    }
    assertNoDeniedBinaryExtension(entry.path);
    if (entry.uncompressedSize > INTAKE_LIMITS.maxEntryBytes) {
      throw new PaperflowError(
        "ZIP_LIMIT_EXCEEDED",
        `Zip entry exceeds maximum file size of ${INTAKE_LIMITS.maxEntryBytes} bytes: ${entry.path}`,
        { limit: INTAKE_LIMITS.maxEntryBytes, path: entry.path, size: entry.uncompressedSize },
      );
    }
    declaredTotal += entry.uncompressedSize;
    if (declaredTotal > INTAKE_LIMITS.maxTotalBytes) {
      throw new PaperflowError(
        "ZIP_LIMIT_EXCEEDED",
        `Zip declared total size exceeds ${INTAKE_LIMITS.maxTotalBytes} bytes`,
        { limit: INTAKE_LIMITS.maxTotalBytes, totalBytes: declaredTotal },
      );
    }
  }
}

function validateCompressedRange(buffer: Buffer, entry: ParsedZipEntry): void {
  const end = entry.dataOffset + entry.compressedSize;
  if (entry.dataOffset < 0 || end > buffer.byteLength) {
    throw new PaperflowError("INVALID_ZIP", "Zip entry data is truncated", {
      compressedSize: entry.compressedSize,
      dataOffset: entry.dataOffset,
      path: entry.path,
    });
  }
}

function validateInflatedEntry(entry: ParsedZipEntry, data: Buffer): void {
  if (data.byteLength !== entry.uncompressedSize) {
    throw new PaperflowError("INVALID_ZIP", "Zip entry size mismatch", {
      declaredSize: entry.uncompressedSize,
      path: entry.path,
      size: data.byteLength,
    });
  }
  if (data.byteLength > INTAKE_LIMITS.maxEntryBytes) {
    throw new PaperflowError(
      "ZIP_LIMIT_EXCEEDED",
      `Zip entry exceeds maximum file size of ${INTAKE_LIMITS.maxEntryBytes} bytes: ${entry.path}`,
      { limit: INTAKE_LIMITS.maxEntryBytes, path: entry.path, size: data.byteLength },
    );
  }
}

function inflateZipEntry(entry: ParsedZipEntry, compressed: Buffer): Buffer {
  if (entry.method === 0) {
    return Buffer.from(compressed);
  }
  if (entry.method === 8) {
    return inflateRawSync(compressed);
  }
  throw new PaperflowError(
    "UNSUPPORTED_ZIP_ENTRY",
    `Unsupported zip compression method: ${entry.method}`,
    { method: entry.method, path: entry.path },
  );
}

function parseZipEntries(buffer: Buffer): ParsedZipEntry[] {
  const eocdOffset = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries: ParsedZipEntry[] = [];
  let offset = centralDirectoryOffset;

  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new PaperflowError("INVALID_ZIP", "Invalid central directory entry", { offset });
    }

    const flags = buffer.readUInt16LE(offset + 8);
    if ((flags & 0x1) !== 0) {
      throw new PaperflowError("UNSUPPORTED_ZIP_ENTRY", "Encrypted zip entries are not supported", {
        offset,
      });
    }

    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength);
    const entryPath = toPosixPath(rawName.toString("utf8"));

    if (!entryPath.endsWith("/")) {
      entries.push({
        compressedSize,
        dataOffset: localFileDataOffset(buffer, localHeaderOffset),
        method,
        path: entryPath,
        uncompressedSize,
      });
    }

    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

function localFileDataOffset(buffer: Buffer, offset: number): number {
  if (buffer.readUInt32LE(offset) !== 0x04034b50) {
    throw new PaperflowError("INVALID_ZIP", "Invalid local file header", { offset });
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  return offset + 30 + nameLength + extraLength;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimumOffset = Math.max(0, buffer.length - 22 - 65_535);
  for (let offset = buffer.length - 22; offset >= minimumOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      return offset;
    }
  }
  throw new PaperflowError("INVALID_ZIP", "Missing zip end of central directory");
}
