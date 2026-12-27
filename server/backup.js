import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import yazl from "yazl";
import yauzl from "yauzl";
import Database from "better-sqlite3";
import {
  DATA_DIR,
  DB_PATH,
  POSTS_DIR,
  COVERS_DIR,
  REVISIONS_DIR,
  TMP_DIR,
  closeDb,
  ensureDirs,
  getDb,
  parseTags,
  getCategoryById,
} from "./db.js";
import { compactText } from "./html.js";
import { ensureFts, removePostSearch, upsertPostSearch } from "./fts.js";
import { readRevisionHtml } from "./assets.js";

export const BACKUP_FORMAT = "h5-personal-blog-backup";
export const BACKUP_FORMAT_VERSION = 1;
export const SAFETY_DIR = path.join(DATA_DIR, "restore-safety");
export const MAX_BACKUP_UPLOAD = 200 * 1024 * 1024;
export const MAX_BACKUP_UNCOMPRESSED = 500 * 1024 * 1024;
export const MAX_BACKUP_FILES = 20000;
const MAX_SAFETY_COPIES = 8;

const CONTENT_DIRS = ["covers", "revisions", "posts"];
const ALLOWED_ROOT_FILES = new Set(["manifest.json"]);
const ALLOWED_DATA_FILES = new Set(["blog.db", ".initialized"]);

let restoreLock = Promise.resolve();

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function backupFilename(date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `h5-blog-backup-${stamp}.zip`;
}

function ensureWorkDirs() {
  ensureDirs();
  fs.mkdirSync(SAFETY_DIR, { recursive: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
}

function isSymlink(full) {
  try {
    return fs.lstatSync(full).isSymbolicLink();
  } catch {
    return false;
  }
}

function walkFiles(root) {
  const files = [];
  if (!fs.existsSync(root) || isSymlink(root)) return files;
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink() || isSymlink(full)) continue;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.isFile()) files.push({ full, rel: nextRel.replace(/\\/g, "/") });
    }
  };
  walk(root, "");
  return files;
}

function addTreeToZip(zipfile, absDir, zipPrefix) {
  const prefix = zipPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!fs.existsSync(absDir) || isSymlink(absDir)) {
    zipfile.addEmptyDirectory(`${prefix}/`);
    return 0;
  }
  let count = 0;
  const files = walkFiles(absDir);
  if (!files.length) zipfile.addEmptyDirectory(`${prefix}/`);
  for (const file of files) {
    zipfile.addFile(file.full, `${prefix}/${file.rel}`);
    count += 1;
  }
  return count;
}

function writeZip(zipfile, destPath) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const out = fs.createWriteStream(destPath);
    zipfile.outputStream.pipe(out);
    zipfile.outputStream.on("error", reject);
    out.on("error", reject);
    out.on("close", resolve);
    zipfile.end();
  });
}

async function snapshotDatabase(destPath) {
  if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  await getDb().backup(destPath);
  const snap = new Database(destPath, { fileMustExist: true });
  try {
    snap.pragma("wal_checkpoint(TRUNCATE)");
    snap.pragma("journal_mode = DELETE");
  } finally {
    snap.close();
  }
  for (const extra of [`${destPath}-wal`, `${destPath}-shm`]) {
    if (fs.existsSync(extra)) fs.rmSync(extra, { force: true });
  }
}

export async function createBackupArchive(destPath) {
  ensureWorkDirs();
  const workDir = fs.mkdtempSync(path.join(TMP_DIR, "backup-"));
  try {
    const snapPath = path.join(workDir, "blog.db");
    await snapshotDatabase(snapPath);

    const snap = new Database(snapPath, { readonly: true, fileMustExist: true });
    let dbUserVersion = 0;
    try {
      dbUserVersion = Number(snap.pragma("user_version", { simple: true }) || 0);
    } finally {
      snap.close();
    }

    const zipfile = new yazl.ZipFile();
    let fileCount = 1;
    zipfile.addFile(snapPath, "data/blog.db");

    const initPath = path.join(DATA_DIR, ".initialized");
    if (fs.existsSync(initPath) && !isSymlink(initPath)) {
      zipfile.addFile(initPath, "data/.initialized");
      fileCount += 1;
    }

    fileCount += addTreeToZip(zipfile, COVERS_DIR, "data/covers");
    fileCount += addTreeToZip(zipfile, REVISIONS_DIR, "data/revisions");
    fileCount += addTreeToZip(zipfile, POSTS_DIR, "data/posts");

    const manifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      app: "h5-personal-blog",
      createdAt: new Date().toISOString(),
      dbUserVersion,
      includes: ["data/blog.db", "data/covers", "data/revisions", "data/posts", "data/.initialized"],
      excludes: [".env", "ADMIN_PASSWORD", "SESSION_SECRET", "node_modules", "client/dist", "logs", "data/tmp", "data/restore-safety"],
      fileCount,
    };
    zipfile.addBuffer(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), "manifest.json");
    await writeZip(zipfile, destPath);
    return { destPath, manifest };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function zipReadError(err) {
  const message = String(err?.message || err || "");
  if (/invalid relative path|absolute path|invalid characters|backslash/i.test(message) || message.includes("..")) {
    return fail("备份文件包含不安全的路径");
  }
  return fail("无法读取压缩包，请确认是本博客导出的 zip 备份");
}

function collectZipEntries(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(zipReadError(err));
      const entries = [];
      zip.readEntry();
      zip.on("entry", (entry) => {
        entries.push(entry);
        zip.readEntry();
      });
      zip.on("end", () => resolve(entries));
      zip.on("error", (zipErr) => reject(zipReadError(zipErr)));
    });
  });
}

function isZipSymlink(entry) {
  const madeBy = entry.versionMadeBy >> 8;
  const attr = entry.externalFileAttributes >>> 0;
  if (madeBy === 3) {
    const mode = (attr >> 16) & 0xffff;
    if ((mode & 0o170000) === 0o120000) return true;
  }
  return false;
}

export function normalizeBackupEntryName(name) {
  if (name == null) return null;
  let value = String(name).replaceAll("\0", "");
  if (!value) return null;
  value = value.replace(/\\/g, "/");
  if (value.startsWith("/") || value.startsWith("//") || /^[a-zA-Z]:/.test(value)) return null;
  const parts = [];
  for (const raw of value.split("/")) {
    if (!raw || raw === ".") continue;
    if (raw === ".." || raw === "...") return null;
    if (/^[.]{2,}$/.test(raw)) return null;
    parts.push(raw);
  }
  if (!parts.length) return value.endsWith("/") ? "" : null;
  return parts.join("/") + (value.endsWith("/") ? "/" : "");
}

function isAllowedBackupPath(normalized) {
  const clean = normalized.replace(/\/+$/, "");
  if (!clean) return false;
  if (ALLOWED_ROOT_FILES.has(clean)) return true;
  if (clean === "data") return true;
  if (!clean.startsWith("data/")) return false;
  const rest = clean.slice("data/".length);
  if (ALLOWED_DATA_FILES.has(rest)) return true;
  const top = rest.split("/")[0];
  return CONTENT_DIRS.includes(top);
}

function inspectSqliteBackup(dbPath) {
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch {
    throw fail("备份中的数据库无法打开，文件可能已损坏");
  }
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw fail("备份中的数据库未通过完整性检查");
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    );
    if (!tables.has("posts")) {
      throw fail("这个文件不是本博客的备份");
    }
    db.prepare("SELECT id, slug, title FROM posts LIMIT 1").get();
    return {
      userVersion: Number(db.pragma("user_version", { simple: true }) || 0),
      postCount: db.prepare("SELECT COUNT(*) AS n FROM posts").get().n,
    };
  } catch (err) {
    if (err.status) throw err;
    throw fail("这个文件不是本博客的备份");
  } finally {
    db.close();
  }
}

function readZipFile(zipPath, entry) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(zipReadError(err));
      zip.readEntry();
      zip.on("entry", (current) => {
        if (current.fileName !== entry.fileName) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(current, (streamErr, stream) => {
          if (streamErr) return reject(fail("无法读取备份中的文件"));
          const chunks = [];
          let size = 0;
          stream.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BACKUP_UNCOMPRESSED) {
              stream.destroy();
              reject(fail("备份文件过大"));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("error", () => reject(fail("无法读取备份中的文件")));
          stream.on("end", () => resolve(Buffer.concat(chunks)));
        });
      });
      zip.on("end", () => reject(fail("备份中缺少必要文件")));
      zip.on("error", (zipErr) => reject(zipReadError(zipErr)));
    });
  });
}

function extractZipEntry(zipPath, entry, dest) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(zipReadError(err));
      zip.readEntry();
      zip.on("entry", (current) => {
        if (current.fileName !== entry.fileName) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(current, (streamErr, stream) => {
          if (streamErr) return reject(fail("无法读取备份中的文件"));
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const out = fs.createWriteStream(dest);
          let written = 0;
          stream.on("data", (chunk) => {
            written += chunk.length;
            if (written > MAX_BACKUP_UNCOMPRESSED) {
              stream.destroy();
              out.destroy();
              try { fs.unlinkSync(dest); } catch { /* ignore */ }
              reject(fail("备份文件过大"));
            }
          });
          stream.on("error", () => reject(fail("无法读取备份中的文件")));
          out.on("error", () => reject(fail("无法写出备份文件")));
          out.on("finish", () => resolve(written));
          stream.pipe(out);
        });
      });
      zip.on("end", () => reject(fail("备份中缺少必要文件")));
      zip.on("error", (zipErr) => reject(zipReadError(zipErr)));
    });
  });
}

export async function validateBackupArchive(zipPath) {
  if (!zipPath || !fs.existsSync(zipPath)) throw fail("请选择备份文件");
  const stat = fs.statSync(zipPath);
  if (!stat.isFile() || stat.size < 22) throw fail("这个文件不是本博客的备份");
  if (stat.size > MAX_BACKUP_UPLOAD) throw fail("备份文件过大，请控制在 200 MB 以内");

  const entries = await collectZipEntries(zipPath);
  if (!entries.length) throw fail("这个文件不是本博客的备份");
  if (entries.length > MAX_BACKUP_FILES) throw fail("备份中的文件数量过多");

  const planned = [];
  let uncompressed = 0;
  const seen = new Set();

  for (const entry of entries) {
    if (isZipSymlink(entry)) throw fail("备份文件包含不安全的链接");
    const normalized = normalizeBackupEntryName(entry.fileName);
    if (normalized == null) throw fail("备份文件包含不安全的路径");
    if (!normalized) continue;
    const key = normalized.replace(/\/+$/, "");
    if (seen.has(key)) throw fail("备份文件包含重复路径");
    seen.add(key);
    if (!isAllowedBackupPath(normalized)) {
      throw fail("备份文件包含不允许的内容");
    }
    const isDir = normalized.endsWith("/") || entry.fileName.endsWith("/");
    if (!isDir) {
      uncompressed += Number(entry.uncompressedSize || 0);
      if (uncompressed > MAX_BACKUP_UNCOMPRESSED) throw fail("备份文件过大");
      planned.push({ entry, normalized: key });
    }
  }

  const names = new Set(planned.map((item) => item.normalized));
  if (!names.has("manifest.json") || !names.has("data/blog.db")) {
    throw fail("这个文件不是本博客的备份");
  }

  const manifestEntry = planned.find((item) => item.normalized === "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse((await readZipFile(zipPath, manifestEntry.entry)).toString("utf8"));
  } catch {
    throw fail("这个文件不是本博客的备份");
  }
  if (
    !manifest
    || manifest.format !== BACKUP_FORMAT
    || manifest.app !== "h5-personal-blog"
    || Number(manifest.formatVersion) !== BACKUP_FORMAT_VERSION
  ) {
    throw fail("这个文件不是本博客的备份");
  }

  return { manifest, planned, uncompressed };
}

async function extractValidatedBackup(zipPath, planned, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const destRoot = fs.realpathSync(destDir);
  for (const item of planned) {
    const dest = path.resolve(destRoot, item.normalized);
    if (dest !== destRoot && !dest.startsWith(destRoot + path.sep)) {
      throw fail("备份文件包含不安全的路径");
    }
    await extractZipEntry(zipPath, item.entry, dest);
  }
  const dbPath = path.join(destRoot, "data", "blog.db");
  if (!fs.existsSync(dbPath)) throw fail("这个文件不是本博客的备份");
  inspectSqliteBackup(dbPath);
}

function removeLiveSqliteFiles() {
  for (const name of ["blog.db", "blog.db-wal", "blog.db-shm", "blog.db-journal"]) {
    const full = path.join(DATA_DIR, name);
    if (fs.existsSync(full)) fs.rmSync(full, { force: true });
  }
}

function replaceContentFrom(stagingDataDir) {
  closeDb();
  removeLiveSqliteFiles();

  for (const dir of CONTENT_DIRS) {
    const live = path.join(DATA_DIR, dir);
    fs.rmSync(live, { recursive: true, force: true });
    const src = path.join(stagingDataDir, dir);
    if (fs.existsSync(src)) {
      fs.cpSync(src, live, { recursive: true, dereference: true });
    } else {
      fs.mkdirSync(live, { recursive: true });
    }
  }

  const initLive = path.join(DATA_DIR, ".initialized");
  const initSrc = path.join(stagingDataDir, ".initialized");
  if (fs.existsSync(initLive)) fs.rmSync(initLive, { force: true });
  if (fs.existsSync(initSrc)) fs.copyFileSync(initSrc, initLive);

  fs.copyFileSync(path.join(stagingDataDir, "blog.db"), DB_PATH);
  ensureDirs();
}

function rebuildSearchIndex() {
  const db = getDb();
  ensureFts(db);
  return db.transaction(() => {
    db.prepare("DELETE FROM posts_fts").run();
    const rows = db.prepare("SELECT * FROM posts WHERE published = 1").all();
    for (const row of rows) {
      const html = row.published_revision_id ? (readRevisionHtml(row.published_revision_id) || "") : "";
      const tags = parseTags(row.tags);
      const category = getCategoryById(row.category_id)?.name || "";
      const body = compactText(html);
      upsertPostSearch(db, {
        id: row.id,
        title: row.title,
        summary: row.summary || "",
        tags: tags.join(" "),
        category,
        body,
      });
    }
    const unpublished = db.prepare("SELECT id FROM posts WHERE published = 0").all();
    for (const row of unpublished) removePostSearch(db, row.id);
    return rows.length;
  })();
}

function assertSiteReadable() {
  const db = getDb();
  const integrity = db.pragma("integrity_check", { simple: true });
  if (integrity !== "ok") throw fail("恢复后的数据库未通过完整性检查", 500);
  const published = db.prepare(`
    SELECT id, slug, published_revision_id
      FROM posts
     WHERE published = 1
  `).all();
  for (const row of published) {
    if (!row.published_revision_id) {
      throw fail(`恢复后的文章缺少正文：${row.slug}`, 500);
    }
    const html = readRevisionHtml(row.published_revision_id);
    if (html == null) {
      throw fail(`恢复后的文章正文文件缺失：${row.slug}`, 500);
    }
  }
  const ftsCount = db.prepare("SELECT COUNT(*) AS n FROM posts_fts").get().n;
  if (ftsCount !== published.length) {
    throw fail("恢复后的搜索索引与文章不一致", 500);
  }
  return {
    posts: db.prepare("SELECT COUNT(*) AS n FROM posts").get().n,
    published: published.length,
    userVersion: Number(db.pragma("user_version", { simple: true }) || 0),
  };
}

function pruneSafetyCopies() {
  if (!fs.existsSync(SAFETY_DIR)) return;
  const files = fs.readdirSync(SAFETY_DIR)
    .filter((name) => name.endsWith(".zip"))
    .map((name) => {
      const full = path.join(SAFETY_DIR, name);
      return { name, full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (const extra of files.slice(MAX_SAFETY_COPIES)) {
    fs.rmSync(extra.full, { force: true });
  }
}

export function listSafetyCopies() {
  ensureWorkDirs();
  if (!fs.existsSync(SAFETY_DIR)) return [];
  return fs.readdirSync(SAFETY_DIR)
    .filter((name) => name.endsWith(".zip"))
    .map((name) => {
      const full = path.join(SAFETY_DIR, name);
      const stat = fs.statSync(full);
      return { name, size: stat.size, createdAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function restoreFromArchiveUnlocked(zipPath) {
  ensureWorkDirs();
  const validated = await validateBackupArchive(zipPath);
  const stagingRoot = fs.mkdtempSync(path.join(TMP_DIR, "restore-"));
  const safetyName = `pre-restore-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}.zip`;
  const safetyPath = path.join(SAFETY_DIR, safetyName);

  try {
    await extractValidatedBackup(zipPath, validated.planned, stagingRoot);
    await createBackupArchive(safetyPath);
    pruneSafetyCopies();

    try {
      replaceContentFrom(path.join(stagingRoot, "data"));
      getDb();
      rebuildSearchIndex();
      const summary = assertSiteReadable();
      return {
        ok: true,
        safetyCopy: safetyName,
        posts: summary.posts,
        published: summary.published,
        userVersion: summary.userVersion,
        backupCreatedAt: validated.manifest.createdAt || null,
      };
    } catch (err) {
      try {
        const safetyValidated = await validateBackupArchive(safetyPath);
        const rollbackRoot = fs.mkdtempSync(path.join(TMP_DIR, "rollback-"));
        try {
          await extractValidatedBackup(safetyPath, safetyValidated.planned, rollbackRoot);
          replaceContentFrom(path.join(rollbackRoot, "data"));
          getDb();
          rebuildSearchIndex();
        } finally {
          fs.rmSync(rollbackRoot, { recursive: true, force: true });
        }
      } catch (rollbackErr) {
        console.error("restore rollback failed", rollbackErr);
        try { getDb(); } catch { /* ignore */ }
      }
      if (err.status) throw err;
      throw fail(err.message || "恢复失败，已尝试回到恢复前的数据", 500);
    }
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export function restoreFromArchive(zipPath) {
  const run = restoreLock.then(() => restoreFromArchiveUnlocked(zipPath), () => restoreFromArchiveUnlocked(zipPath));
  restoreLock = run.then(() => undefined, () => undefined);
  return run;
}
