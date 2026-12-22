import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yazl from "yazl";
import yauzl from "yauzl";
import { PASSWORD, htmlForm, startServer } from "../test-support/server.js";

let server;
let cookie = "";

test.before(async () => {
  server = await startServer();
  const unlock = await server.request("/api/admin/unlock", { method: "POST", json: { password: PASSWORD } });
  assert.equal(unlock.status, 200);
  const raw = await fetch(`${server.base}/api/admin/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  cookie = (raw.headers.get("set-cookie") || "").split(";")[0];
});

test.after(async () => {
  await server?.stop();
});

function zipNames(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return reject(err);
      const names = [];
      zip.readEntry();
      zip.on("entry", (entry) => {
        names.push(entry.fileName);
        zip.readEntry();
      });
      zip.on("end", () => resolve(names));
      zip.on("error", reject);
    });
  });
}

async function writeZip(zipPath, files) {
  const zipfile = new yazl.ZipFile();
  for (const [name, content] of Object.entries(files)) {
    zipfile.addBuffer(Buffer.isBuffer(content) ? content : Buffer.from(String(content)), name);
  }
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    zipfile.outputStream.pipe(out);
    zipfile.outputStream.on("error", reject);
    out.on("error", reject);
    out.on("close", resolve);
    zipfile.end();
  });
}

function rewriteZipName(zipPath, fromName, toName) {
  if (fromName.length !== toName.length) {
    throw new Error("zip name rewrite needs equal lengths");
  }
  const buf = fs.readFileSync(zipPath);
  const from = Buffer.from(fromName);
  const to = Buffer.from(toName);
  let offset = 0;
  let replaced = 0;
  while (offset <= buf.length - from.length) {
    const found = buf.indexOf(from, offset);
    if (found < 0) break;
    to.copy(buf, found);
    replaced += 1;
    offset = found + from.length;
  }
  if (!replaced) throw new Error(`could not rewrite ${fromName}`);
  fs.writeFileSync(zipPath, buf);
}

async function downloadBackup() {
  const res = await fetch(`${server.base}/api/admin/backup`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /zip/);
  const buf = Buffer.from(await res.arrayBuffer());
  const zipPath = path.join(os.tmpdir(), `blog-backup-${Date.now()}.zip`);
  fs.writeFileSync(zipPath, buf);
  return zipPath;
}

async function restoreBackup(zipPath, { confirm = "restore", filename = "backup.zip" } = {}) {
  const form = new FormData();
  form.set("backup", new Blob([fs.readFileSync(zipPath)], { type: "application/zip" }), filename);
  if (confirm != null) form.set("confirm", confirm);
  const res = await fetch(`${server.base}/api/admin/restore`, {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test("backup and restore require the admin cookie", async () => {
  const backup = await fetch(`${server.base}/api/admin/backup`);
  assert.equal(backup.status, 401);
  const restore = await fetch(`${server.base}/api/admin/restore`, { method: "POST" });
  assert.equal(restore.status, 401);
});

test("a downloaded backup contains the database snapshot and site files, not secrets", async () => {
  const zipPath = await downloadBackup();
  try {
    const names = await zipNames(zipPath);
    assert.ok(names.includes("manifest.json"));
    assert.ok(names.includes("data/blog.db"));
    assert.ok(names.some((name) => name.startsWith("data/covers/")));
    assert.ok(names.some((name) => name.startsWith("data/revisions/")));
    assert.ok(!names.some((name) => name.includes(".env")));
    assert.ok(!names.some((name) => name.includes("blog.db-wal")));
    assert.ok(!names.some((name) => name.startsWith("data/tmp/")));
    assert.ok(!names.some((name) => name.includes("restore-safety")));
    assert.ok(!names.some((name) => name.includes("node_modules")));
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
});

test("restore rejects archives that are not this blog, without changing live posts", async () => {
  const before = (await server.request("/api/posts?limit=50")).data.posts.map((post) => post.slug).sort();
  const badPath = path.join(os.tmpdir(), `blog-bad-${Date.now()}.zip`);
  await writeZip(badPath, {
    "manifest.json": JSON.stringify({ format: "something-else", app: "other", formatVersion: 1 }),
    "data/blog.db": "not-a-database",
  });
  try {
    const denied = await restoreBackup(badPath);
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /不是本博客的备份/);
    const after = (await server.request("/api/posts?limit=50")).data.posts.map((post) => post.slug).sort();
    assert.deepEqual(after, before);
  } finally {
    fs.rmSync(badPath, { force: true });
  }
});

test("restore rejects path traversal and unexpected files", async () => {
  const traversal = path.join(os.tmpdir(), `blog-trav-${Date.now()}.zip`);
  await writeZip(traversal, {
    "manifest.json": JSON.stringify({ format: "h5-personal-blog-backup", app: "h5-personal-blog", formatVersion: 1 }),
    "data/blog.db": "x",
    "aa/.env": "ADMIN_PASSWORD=stolen",
  });
  rewriteZipName(traversal, "aa/.env", "../.env");
  const unexpected = path.join(os.tmpdir(), `blog-extra-${Date.now()}.zip`);
  await writeZip(unexpected, {
    "manifest.json": JSON.stringify({ format: "h5-personal-blog-backup", app: "h5-personal-blog", formatVersion: 1 }),
    "data/blog.db": "x",
    ".env": "ADMIN_PASSWORD=stolen",
  });
  try {
    const trav = await restoreBackup(traversal);
    assert.equal(trav.status, 400);
    assert.match(trav.data.error, /不安全的路径/);
    const extra = await restoreBackup(unexpected);
    assert.equal(extra.status, 400);
    assert.match(extra.data.error, /不允许的内容/);
  } finally {
    fs.rmSync(traversal, { force: true });
    fs.rmSync(unexpected, { force: true });
  }
});

test("restore requires explicit confirmation", async () => {
  const zipPath = await downloadBackup();
  try {
    const denied = await restoreBackup(zipPath, { confirm: "" });
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /请确认后再恢复备份/);
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
});

test("restore brings back posts, drafts, search, and keeps the admin password", async () => {
  const zipPath = await downloadBackup();
  const created = await server.request("/api/admin/posts", {
    method: "POST",
    form: htmlForm({ title: "恢复前多出来的文章", intent: "publish" }, "<p>这篇不该在恢复后出现。</p>"),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const extraSlug = created.data.post.slug;

  const listed = (await server.request("/api/admin/posts")).data.posts.find((post) => post.slug === "bangwan-sanbu");
  const draft = await server.request(`/api/admin/posts/${listed.id}`, {
    method: "PATCH",
    form: htmlForm({ title: "恢复前改过的草稿标题" }),
  });
  assert.equal(draft.status, 200);

  try {
    const restored = await restoreBackup(zipPath);
    assert.equal(restored.status, 200, JSON.stringify(restored.data));
    assert.equal(restored.data.ok, true);
    assert.ok(restored.data.safetyCopy);
    assert.ok(fs.existsSync(path.join(server.dataDir, "restore-safety", restored.data.safetyCopy)));

    const extra = await server.request(`/api/posts/${extraSlug}`);
    assert.equal(extra.status, 404);

    const live = await server.request("/api/posts/bangwan-sanbu");
    assert.equal(live.status, 200);
    assert.equal(live.data.post.title, "傍晚散步时，城市会把声音还给你");

    const content = await fetch(`${server.base}/media/articles/bangwan-sanbu/live/`);
    assert.equal(content.status, 200);
    const html = await content.text();
    assert.match(html, /html/i);

    const search = await server.request(`/api/search?q=${encodeURIComponent("散步")}`);
    assert.ok(search.data.posts.some((post) => post.slug === "bangwan-sanbu"));

    const admin = await server.request("/api/admin/posts");
    assert.equal(admin.status, 200);
    const bangwan = admin.data.posts.find((post) => post.slug === "bangwan-sanbu");
    assert.equal(bangwan.status, "published");

    const stillLockedOut = await fetch(`${server.base}/api/admin/posts`);
    assert.equal(stillLockedOut.status, 401);
    const unlock = await server.request("/api/admin/unlock", { method: "POST", json: { password: PASSWORD } });
    assert.equal(unlock.status, 200);
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
});
