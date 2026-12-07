import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

let instance = 0;

// db.js reads BLOG_DATA_DIR once at import time and caches its connection,
// so each scenario loads a fresh module instance pointed at its own directory.
async function openWithCurrentCode(dataDir) {
  process.env.BLOG_DATA_DIR = dataDir;
  instance += 1;
  const mod = await import(`../server/db.js?instance=${instance}`);
  return { mod, db: mod.getDb() };
}

function makeV1(dataDir) {
  fs.mkdirSync(path.join(dataDir, "posts"), { recursive: true });
  const db = new Database(path.join(dataDir, "blog.db"));
  db.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      cover_file TEXT,
      html_file TEXT NOT NULL DEFAULT '',
      search_text TEXT NOT NULL DEFAULT '',
      published INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(`
    INSERT INTO posts (slug, title, summary, tags, html_file, published, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run("old-live", "旧文章", "摘要", '["笔记"]', "old-live.html", 1, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
  insert.run("old-hidden", "旧草稿", "", "[]", "old-hidden.html", 0, "2026-01-03T00:00:00.000Z", "2026-01-03T00:00:00.000Z");
  fs.writeFileSync(path.join(dataDir, "posts", "old-live.html"), `<p>${"迁移正文".repeat(200)}</p>`);
  fs.writeFileSync(path.join(dataDir, "posts", "old-hidden.html"), "<p>草稿正文</p>");
  db.close();
}

const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blog-migrate-"));
  dirs.push(dir);
  return dir;
}

test.after(() => {
  delete process.env.BLOG_DATA_DIR;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function indexNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name);
}

test("a v1 database migrates to the current schema without losing posts", async () => {
  const dir = tempDir();
  makeV1(dir);
  const { db } = await openWithCurrentCode(dir);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), 5);

    const slugs = db.prepare("SELECT slug FROM categories ORDER BY sort_order").all().map((row) => row.slug);
    assert.deepEqual(slugs, ["jishu", "shenghuo"]);

    const live = db.prepare("SELECT * FROM posts WHERE slug = 'old-live'").get();
    const hidden = db.prepare("SELECT * FROM posts WHERE slug = 'old-hidden'").get();
    assert.ok(live.published_revision_id, "published post gets a live revision");
    assert.equal(live.draft_revision_id, live.published_revision_id);
    assert.equal(hidden.published_revision_id, null);
    assert.ok(hidden.draft_revision_id, "unpublished post keeps its body as a draft");
    assert.ok(live.preview_token && hidden.preview_token);

    const body = fs.readFileSync(path.join(dir, "revisions", String(live.published_revision_id), "index.html"), "utf8");
    assert.ok(body.includes("迁移正文"));

    assert.equal(live.reading_minutes, 2);
    assert.equal(hidden.reading_minutes, null);
    assert.equal(live.edited_at, live.updated_at);

    const hits = db.prepare("SELECT rowid FROM posts_fts WHERE posts_fts MATCH ?").all('"迁 移"');
    assert.deepEqual(hits.map((row) => row.rowid), [live.id]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM posts_fts WHERE rowid = ?").get(hidden.id).n, 0);

    const indexes = indexNames(db);
    for (const name of ["idx_posts_published_created_id", "idx_posts_published_updated", "idx_posts_category_created", "idx_posts_category_updated"]) {
      assert.ok(indexes.includes(name), `missing ${name}`);
    }
  } finally {
    db.close();
  }
});

test("reopening a migrated database changes nothing", async () => {
  const dir = tempDir();
  makeV1(dir);
  let first = await openWithCurrentCode(dir);
  const before = {
    posts: first.db.prepare("SELECT * FROM posts ORDER BY id").all(),
    revisions: first.db.prepare("SELECT COUNT(*) AS n FROM post_revisions").get().n,
  };
  first.db.close();
  const second = await openWithCurrentCode(dir);
  try {
    assert.deepEqual(second.db.prepare("SELECT * FROM posts ORDER BY id").all(), before.posts);
    assert.equal(second.db.prepare("SELECT COUNT(*) AS n FROM post_revisions").get().n, before.revisions);
  } finally {
    second.db.close();
  }
});

test("a v4 database gains edited_at and the v5 indexes", async () => {
  const dir = tempDir();
  makeV1(dir);
  const migrated = await openWithCurrentCode(dir);
  migrated.db.close();

  const raw = new Database(path.join(dir, "blog.db"));
  raw.exec(`
    DROP INDEX idx_posts_published_created_id;
    DROP INDEX idx_posts_published_updated;
    DROP INDEX idx_posts_category_created;
    DROP INDEX idx_posts_category_updated;
    ALTER TABLE posts DROP COLUMN edited_at;
    CREATE INDEX idx_posts_published_created ON posts (published, created_at DESC);
    UPDATE posts SET updated_at = '2026-02-01T00:00:00.000Z';
  `);
  raw.pragma("user_version = 4");
  raw.close();

  const { db } = await openWithCurrentCode(dir);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), 5);
    const rows = db.prepare("SELECT updated_at, edited_at FROM posts").all();
    assert.ok(rows.length > 0);
    for (const row of rows) assert.equal(row.edited_at, "2026-02-01T00:00:00.000Z");
    const indexes = indexNames(db);
    assert.ok(!indexes.includes("idx_posts_published_created"));
    assert.ok(indexes.includes("idx_posts_published_created_id"));
  } finally {
    db.close();
  }
});
