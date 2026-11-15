import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Request } from "express";

import { HttpError } from "./http-error.js";

export const MAX_ID_CARD_BYTES = 5 * 1024 * 1024; // 5,242,880 bytes (5 MB)
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export type IdCardSide = "front" | "back";
export type IdCardMimeType = "image/jpeg" | "image/png";

export const DEFAULT_ID_CARD_STORAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../storage/worker-ids"
);

const STORAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$/;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parseIdCardSide(value: unknown): IdCardSide {
  if (value === "front" || value === "back") return value;
  throw new HttpError(400, "Mặt ảnh CCCD phải là front hoặc back.");
}

/**
 * Inspects actual binary magic bytes of the file buffer.
 * - JPEG starts with FF D8 FF
 * - PNG starts with 89 50 4E 47 0D 0A 1A 0A
 */
export function detectImageMime(buffer: Buffer): IdCardMimeType | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

export function validateIdCardPayload(
  buffer: Buffer,
  declaredMime?: string | null
): { mimeType: IdCardMimeType; sizeBytes: number; sha256: string } {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new HttpError(400, "Tệp ảnh CCCD không được để trống.");
  }
  if (buffer.length > MAX_ID_CARD_BYTES) {
    throw new HttpError(400, "Ảnh CCCD không được vượt quá 5 MB.");
  }

  const normalizedMime = declaredMime ? declaredMime.split(";")[0].trim().toLowerCase() : "";
  if (normalizedMime && normalizedMime !== "image/jpeg" && normalizedMime !== "image/png") {
    throw new HttpError(400, "Chỉ chấp nhận ảnh CCCD định dạng JPEG hoặc PNG.");
  }

  const detectedMime = detectImageMime(buffer);
  if (!detectedMime) {
    throw new HttpError(400, "Nội dung tệp không phải ảnh JPEG hoặc PNG hợp lệ.");
  }

  if (normalizedMime && normalizedMime !== detectedMime) {
    throw new HttpError(400, "Định dạng MIME khai báo không khớp với nội dung thực tế của tệp ảnh.");
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return {
    mimeType: detectedMime,
    sizeBytes: buffer.length,
    sha256,
  };
}

export function generateStorageKey(mimeType: IdCardMimeType): string {
  const ext = mimeType === "image/png" ? "png" : "jpg";
  return `${randomUUID().toLowerCase()}.${ext}`;
}

export function resolveSafeStoragePath(
  storageKey: string,
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR
): string {
  if (typeof storageKey !== "string" || !STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new HttpError(400, "Khóa lưu trữ ảnh không hợp lệ.");
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(resolvedRoot, storageKey);
  if (
    path.dirname(resolvedFile) !== resolvedRoot ||
    !resolvedFile.startsWith(resolvedRoot + path.sep)
  ) {
    throw new HttpError(400, "Khóa lưu trữ ảnh không hợp lệ.");
  }
  return resolvedFile;
}

export async function writeIdCardFile(
  storageKey: string,
  buffer: Buffer,
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR
): Promise<string> {
  const targetPath = resolveSafeStoragePath(storageKey, rootDir);
  await mkdir(path.resolve(rootDir), { recursive: true });
  await writeFile(targetPath, buffer, { flag: "wx" });
  return targetPath;
}

export async function readIdCardFile(
  storageKey: string,
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR
): Promise<Buffer> {
  const targetPath = resolveSafeStoragePath(storageKey, rootDir);
  try {
    return await readFile(targetPath);
  } catch {
    throw new HttpError(404, "Không tìm thấy tệp ảnh CCCD.");
  }
}

export async function removeIdCardFileQuietly(
  storageKey: string,
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR
): Promise<void> {
  try {
    const targetPath = resolveSafeStoragePath(storageKey, rootDir);
    await unlink(targetPath);
  } catch {
    // Ignore cleanup errors for missing or already-removed files
  }
}

export const CLEANUP_MANIFEST_FILENAME = ".cleanup-queue.json";
export const CLEANUP_FALLBACK_PREFIX = ".cleanup-queue.fallback.";
const RENAME_MAX_RETRIES = 3;
const DEFAULT_RENAME_RETRY_DELAY_MS = 25;

type CleanupManifest = {
  keys: string[];
  updatedAt: string;
};

export type ManifestWriteOptions = {
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  writeFileFn?: (filePath: string, content: string, encoding: BufferEncoding) => Promise<void>;
  retryDelayMs?: number;
};

let manifestLock: Promise<void> = Promise.resolve();
const fallbackKeysByRoot = new Map<string, Set<string>>();
const loggedActiveSkipKeys = new Set<string>();

function withManifestLock<T>(task: () => Promise<T>): Promise<T> {
  const run = manifestLock.then(task, task);
  manifestLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function resolveManifestPath(rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR): string {
  return path.join(path.resolve(rootDir), CLEANUP_MANIFEST_FILENAME);
}

function isFallbackFilename(name: string): boolean {
  return name.startsWith(CLEANUP_FALLBACK_PREFIX) && name.endsWith(".json");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonKeysFile(filePath: string): Promise<string[]> {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<CleanupManifest>;
  if (!Array.isArray(parsed.keys)) return [];
  return parsed.keys.filter((k): k is string => typeof k === "string" && STORAGE_KEY_PATTERN.test(k));
}

async function readManifestUnlocked(rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR): Promise<string[]> {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = resolveManifestPath(resolvedRoot);
  const merged = new Set<string>();

  try {
    for (const k of await readJsonKeysFile(manifestPath)) {
      merged.add(k);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      console.warn(`[id-card-storage] Không thể đọc manifest cleanup (${code ?? "UNKNOWN_ERROR"}).`);
    }
  }

  // Merge any persisted fallback journal files created when main manifest rename failed
  try {
    const entries = await readdir(resolvedRoot);
    for (const entry of entries) {
      if (isFallbackFilename(entry)) {
        try {
          for (const k of await readJsonKeysFile(path.join(resolvedRoot, entry))) {
            merged.add(k);
          }
        } catch {
          // Ignore unreadable fallback file
        }
      }
    }
  } catch {
    // Directory may not exist yet
  }

  // Merge in-memory fallback set if present
  const memFallback = fallbackKeysByRoot.get(resolvedRoot);
  if (memFallback) {
    for (const k of memFallback) {
      merged.add(k);
    }
  }

  return Array.from(merged);
}

async function removeFallbackFilesUnlocked(resolvedRoot: string): Promise<void> {
  try {
    const entries = await readdir(resolvedRoot);
    for (const entry of entries) {
      if (isFallbackFilename(entry)) {
        await unlink(path.join(resolvedRoot, entry)).catch(() => {});
      }
    }
  } catch {
    // Ignore directory read errors
  }
}

async function preserveKeysInFallbackUnlocked(
  resolvedRoot: string,
  keys: string[],
  writeFileImpl: (filePath: string, content: string, encoding: BufferEncoding) => Promise<void> = writeFile
): Promise<void> {
  let memSet = fallbackKeysByRoot.get(resolvedRoot);
  if (!memSet) {
    memSet = new Set<string>();
    fallbackKeysByRoot.set(resolvedRoot, memSet);
  }
  for (const k of keys) {
    if (STORAGE_KEY_PATTERN.test(k)) memSet.add(k);
  }

  const fallbackPath = path.join(resolvedRoot, `${CLEANUP_FALLBACK_PREFIX}${randomUUID()}.json`);
  const payload: CleanupManifest = {
    keys: Array.from(memSet),
    updatedAt: new Date().toISOString(),
  };
  try {
    await writeFileImpl(fallbackPath, JSON.stringify(payload, null, 2), "utf8");
  } catch (fallbackErr) {
    const fCode = (fallbackErr as NodeJS.ErrnoException | undefined)?.code;
    console.warn(`[id-card-storage] Không thể ghi fallback file trên đĩa (code=${fCode ?? "ERROR"}), đã giữ trong bộ nhớ.`);
  }
}

export function getInMemoryFallbackKeys(rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR): string[] {
  const resolvedRoot = path.resolve(rootDir);
  return Array.from(fallbackKeysByRoot.get(resolvedRoot) ?? []);
}

async function writeManifestAtomicUnlocked(
  keys: string[],
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR,
  options: ManifestWriteOptions = {}
): Promise<void> {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = resolveManifestPath(resolvedRoot);
  const tmpPath = path.join(resolvedRoot, `${CLEANUP_MANIFEST_FILENAME}.${randomUUID()}.tmp`);
  const cleanKeys = Array.from(new Set(keys.filter((k) => STORAGE_KEY_PATTERN.test(k))));
  const payload: CleanupManifest = {
    keys: cleanKeys,
    updatedAt: new Date().toISOString(),
  };

  const writeFileImpl = options.writeFileFn ?? writeFile;
  const renameImpl = options.renameFn ?? rename;
  const baseDelayMs = options.retryDelayMs ?? DEFAULT_RENAME_RETRY_DELAY_MS;
  let lastError: unknown;
  let tmpWritten = false;

  try {
    await mkdir(resolvedRoot, { recursive: true });
    await writeFileImpl(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    tmpWritten = true;
  } catch (writeErr) {
    lastError = writeErr;
  }

  if (tmpWritten) {
    for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt++) {
      try {
        await renameImpl(tmpPath, manifestPath);
        fallbackKeysByRoot.delete(resolvedRoot);
        await removeFallbackFilesUnlocked(resolvedRoot);
        return;
      } catch (err) {
        lastError = err;
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        const isRetryable = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (isRetryable && attempt < RENAME_MAX_RETRIES) {
          await sleep(baseDelayMs * (attempt + 1));
          continue;
        }
        break;
      }
    }
  }

  // Write or rename failed: clean up temporary file if any, keep existing manifest untouched, and preserve keys in fallback
  await unlink(tmpPath).catch(() => {});
  await preserveKeysInFallbackUnlocked(resolvedRoot, cleanKeys, writeFileImpl);
  const errCode = (lastError as NodeJS.ErrnoException | undefined)?.code;
  console.warn(
    `[id-card-storage] Ghi nguyên tử manifest thất bại sau khi retry (code=${errCode ?? "ERROR"}). Manifest cũ được giữ nguyên, các key mới đã được bảo toàn vào fallback.`
  );
  throw lastError;
}

export async function readCleanupQueue(
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR
): Promise<string[]> {
  return withManifestLock(() => readManifestUnlocked(rootDir));
}

export async function enqueueIdCardCleanup(
  storageKey: string,
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR,
  options: ManifestWriteOptions = {}
): Promise<void> {
  if (!STORAGE_KEY_PATTERN.test(storageKey)) return;
  await withManifestLock(async () => {
    const existing = await readManifestUnlocked(rootDir);
    if (!existing.includes(storageKey)) {
      existing.push(storageKey);
    }
    await writeManifestAtomicUnlocked(existing, rootDir, options);
  });
}

export async function removeKeysFromCleanupQueue(
  keysToRemove: string[],
  rootDir: string = DEFAULT_ID_CARD_STORAGE_DIR,
  options: ManifestWriteOptions = {}
): Promise<void> {
  if (keysToRemove.length === 0) return;
  const removeSet = new Set(keysToRemove);
  await withManifestLock(async () => {
    const existing = await readManifestUnlocked(rootDir);
    const filtered = existing.filter((k) => !removeSet.has(k));
    for (const k of keysToRemove) loggedActiveSkipKeys.delete(k);
    await writeManifestAtomicUnlocked(filtered, rootDir, options);
  });
}

export async function tryDeleteReplacedIdCardFile(
  storageKey: string,
  options: {
    rootDir?: string;
    unlinkFn?: (targetPath: string) => Promise<void>;
    renameFn?: (oldPath: string, newPath: string) => Promise<void>;
    writeFileFn?: (filePath: string, content: string, encoding: BufferEncoding) => Promise<void>;
    retryDelayMs?: number;
  } = {}
): Promise<boolean> {
  const rootDir = options.rootDir ?? DEFAULT_ID_CARD_STORAGE_DIR;
  const unlinkImpl = options.unlinkFn ?? unlink;
  try {
    const targetPath = resolveSafeStoragePath(storageKey, rootDir);
    await unlinkImpl(targetPath);
    loggedActiveSkipKeys.delete(storageKey);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      loggedActiveSkipKeys.delete(storageKey);
      return true;
    }
    console.warn(
      `[id-card-storage] Xóa file CCCD cũ sau DB commit thất bại (key=${storageKey}, code=${code ?? "ERROR"}). Đã đưa vào hàng đợi dọn dẹp.`
    );
    try {
      await enqueueIdCardCleanup(storageKey, rootDir, {
        renameFn: options.renameFn,
        writeFileFn: options.writeFileFn,
        retryDelayMs: options.retryDelayMs,
      });
    } catch {
      // Warning already logged and key already preserved in fallback by writeManifestAtomicUnlocked
    }
    return false;
  }
}

export async function processIdCardCleanupQueue(options: {
  isKeyActiveInDb: (storageKey: string) => Promise<boolean>;
  rootDir?: string;
  unlinkFn?: (targetPath: string) => Promise<void>;
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  retryDelayMs?: number;
}): Promise<{ deleted: string[]; skippedActive: string[]; remaining: string[] }> {
  const rootDir = options.rootDir ?? DEFAULT_ID_CARD_STORAGE_DIR;
  const unlinkImpl = options.unlinkFn ?? unlink;

  return withManifestLock(async () => {
    const queuedKeys = await readManifestUnlocked(rootDir);
    if (queuedKeys.length === 0) {
      return { deleted: [], skippedActive: [], remaining: [] };
    }

    const deleted: string[] = [];
    const skippedActive: string[] = [];
    const remaining: string[] = [];

    for (const key of queuedKeys) {
      let isActive = false;
      try {
        isActive = await options.isKeyActiveInDb(key);
      } catch (dbErr) {
        const dbCode = (dbErr as NodeJS.ErrnoException | undefined)?.code;
        console.warn(
          `[id-card-storage] Tạm hoãn dọn file key=${key} do không kiểm tra được trạng thái DB (code=${dbCode ?? "DB_ERROR"}).`
        );
        remaining.push(key);
        continue;
      }

      if (isActive) {
        if (!loggedActiveSkipKeys.has(key)) {
          loggedActiveSkipKeys.add(key);
          console.warn(
            `[id-card-storage] Tạm giữ key=${key} trong hàng đợi vì đang được bản ghi CCCD hiện hành tham chiếu.`
          );
        }
        skippedActive.push(key);
        remaining.push(key);
        continue;
      }

      try {
        const targetPath = resolveSafeStoragePath(key, rootDir);
        await unlinkImpl(targetPath);
        loggedActiveSkipKeys.delete(key);
        deleted.push(key);
      } catch (unlinkErr) {
        const code = (unlinkErr as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") {
          loggedActiveSkipKeys.delete(key);
          deleted.push(key);
        } else {
          console.warn(
            `[id-card-storage] Retry xóa file CCCD cũ thất bại (key=${key}, code=${code ?? "ERROR"}). Giữ lại trong hàng đợi.`
          );
          remaining.push(key);
        }
      }
    }

    try {
      await writeManifestAtomicUnlocked(remaining, rootDir, {
        renameFn: options.renameFn,
        retryDelayMs: options.retryDelayMs,
      });
    } catch {
      // Keys in `remaining` are already preserved via fallback
    }
    return { deleted, skippedActive, remaining };
  });
}

export function extractMultipartFile(
  rawBody: Buffer,
  contentTypeHeader: string
): { buffer: Buffer; declaredMime: string } {
  const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) {
    throw new HttpError(400, "Thiếu boundary trong dữ liệu multipart/form-data.");
  }

  const delimiter = Buffer.from(`--${boundary}`);
  const headerSeparator = Buffer.from("\r\n\r\n");
  let offset = rawBody.indexOf(delimiter);
  if (offset === -1) {
    throw new HttpError(400, "Dữ liệu tải ảnh lên không hợp lệ.");
  }

  while (offset !== -1) {
    const partStart = offset + delimiter.length;
    if (rawBody.subarray(partStart, partStart + 2).equals(Buffer.from("--"))) {
      break;
    }

    const contentStart = rawBody.subarray(partStart, partStart + 2).equals(Buffer.from("\r\n"))
      ? partStart + 2
      : partStart;
    const nextDelimiter = rawBody.indexOf(delimiter, contentStart);
    if (nextDelimiter === -1) break;

    const headerEnd = rawBody.indexOf(headerSeparator, contentStart);
    if (headerEnd !== -1 && headerEnd < nextDelimiter) {
      const headerText = rawBody.subarray(contentStart, headerEnd).toString("utf8");
      const dispositionMatch = headerText.match(/content-disposition:[^\r\n]*\bname="([^"]+)"/i);
      const fieldName = dispositionMatch?.[1];
      if (fieldName === "file" || fieldName === "image") {
        const mimeMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);
        const declaredMime = (mimeMatch?.[1] ?? "").trim().toLowerCase();
        const bodyStart = headerEnd + headerSeparator.length;
        // Strip the trailing \r\n right before the next boundary delimiter
        const bodyEnd =
          nextDelimiter >= 2 &&
          rawBody[nextDelimiter - 2] === 0x0d &&
          rawBody[nextDelimiter - 1] === 0x0a
            ? nextDelimiter - 2
            : nextDelimiter;
        const fileBuffer = rawBody.subarray(bodyStart, Math.max(bodyStart, bodyEnd));
        return { buffer: fileBuffer, declaredMime };
      }
    }

    offset = nextDelimiter;
  }

  throw new HttpError(400, "Vui lòng đính kèm tệp ảnh CCCD trong trường 'file'.");
}

export async function readUploadedIdCard(
  request: Request
): Promise<{ buffer: Buffer; declaredMime: string }> {
  const contentType = String(request.headers["content-type"] ?? "").trim();
  const normalizedType = contentType.split(";")[0].trim().toLowerCase();
  const isMultipart = normalizedType === "multipart/form-data";
  const isRawImage = normalizedType === "image/jpeg" || normalizedType === "image/png";

  if (!isMultipart && !isRawImage) {
    throw new HttpError(400, "Yêu cầu tải ảnh phải dùng multipart/form-data hoặc image/jpeg, image/png.");
  }

  const maxStreamBytes = isMultipart ? MAX_ID_CARD_BYTES + MULTIPART_OVERHEAD_BYTES : MAX_ID_CARD_BYTES;

  const rawBody = await new Promise<Buffer>((resolve, reject) => {
    if (Buffer.isBuffer(request.body)) {
      if (request.body.length > maxStreamBytes) {
        reject(new HttpError(400, "Ảnh CCCD không được vượt quá 5 MB."));
        return;
      }
      resolve(request.body);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;

    request.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxStreamBytes) {
        tooLarge = true;
        reject(new HttpError(400, "Ảnh CCCD không được vượt quá 5 MB."));
        return;
      }
      chunks.push(buf);
    });

    request.on("end", () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });

    request.on("error", (err) => {
      if (!tooLarge) reject(err);
    });
  });

  if (isMultipart) {
    return extractMultipartFile(rawBody, contentType);
  }
  return { buffer: rawBody, declaredMime: normalizedType };
}

