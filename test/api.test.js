import test from "node:test";
import assert from "node:assert/strict";
import { PASSWORD, htmlForm, startServer } from "../test-support/server.js";

let server;

test.before(async () => {
  server = await startServer();
  const unlock = await server.request("/api/admin/unlock", { method: "POST", json: { password: PASSWORD } });
  assert.equal(unlock.status, 200);
});

test.after(async () => {
  await server?.stop();
});

async function createPost(fields, html) {
  const res = await server.request("/api/admin/posts", { method: "POST", form: htmlForm(fields, html) });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.post;
}

test("admin endpoints require the unlock cookie", async () => {
  const res = await fetch(`${server.base}/api/admin/posts`);
  assert.equal(res.status, 401);
});

test("the home feed pages with a cursor without gaps or repeats", async () => {
  const first = await server.request("/api/posts?limit=2");
  assert.equal(first.data.posts.length, 2);
  assert.equal(first.data.hasMore, true);
  assert.ok(first.data.nextCursor);
  const total = first.data.total;

  const seen = first.data.posts.map((post) => post.slug);
  let cursor = first.data.nextCursor;
  while (cursor) {
    const next = await server.request(`/api/posts?limit=2&cursor=${encodeURIComponent(cursor)}`);
    seen.push(...next.data.posts.map((post) => post.slug));
    cursor = next.data.hasMore ? next.data.nextCursor : null;
  }
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);
});

test("search ranks title hits above body hits and can switch to newest first", async () => {
  const titleHit = await createPost(
    { title: "蓝鲸的迁徙路线", summary: "海洋", tags: "海洋", intent: "publish" },
    "<p>一些和海有关的文字。</p>"
  );
  const bodyHit = await createPost(
    { title: "周末随笔", summary: "杂记", tags: "杂记", intent: "publish" },
    `<p>${"今天读到一段关于蓝鲸的文字。".repeat(3)}</p>`
  );

  const relevance = await server.request(`/api/search?q=${encodeURIComponent("蓝鲸")}`);
  assert.equal(relevance.data.order, "relevance");
  assert.deepEqual(relevance.data.posts.map((post) => post.slug), [titleHit.slug, bodyHit.slug]);
  assert.ok(relevance.data.posts[0].snippet.some((segment) => segment.hit));

  const latest = await server.request(`/api/search?q=${encodeURIComponent("蓝鲸")}&order=latest&limit=1`);
  assert.equal(latest.data.order, "latest");
  assert.equal(latest.data.posts[0].slug, bodyHit.slug);
  assert.equal(latest.data.hasMore, true);
  const latestNext = await server.request(
    `/api/search?q=${encodeURIComponent("蓝鲸")}&order=latest&limit=1&cursor=${encodeURIComponent(latest.data.nextCursor)}`
  );
  assert.deepEqual(latestNext.data.posts.map((post) => post.slug), [titleHit.slug]);
  assert.equal(latestNext.data.hasMore, false);

  const page2 = await server.request(`/api/search?q=${encodeURIComponent("蓝鲸")}&limit=1&page=2`);
  assert.deepEqual(page2.data.posts.map((post) => post.slug), [bodyHit.slug]);
});

test("related reading prefers shared category and tags", async () => {
  const res = await server.request("/api/posts/bangwan-sanbu");
  const slugs = res.data.related.map((post) => post.slug);
  assert.equal(slugs[0], "zuowan-yijian-xiaoshi");
  assert.ok(!slugs.includes("bangwan-sanbu"));
});

test("saving a draft of a published post does not change what readers see", async () => {
  const before = (await server.request("/api/posts/bangwan-sanbu")).data.post;
  const listed = (await server.request("/api/admin/posts")).data.posts.find((post) => post.slug === "bangwan-sanbu");

  const res = await server.request(`/api/admin/posts/${listed.id}`, {
    method: "PATCH",
    form: htmlForm({ title: "草稿里的新标题" }),
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.post.status, "published_with_changes");
  assert.notEqual(res.data.post.editedAt, before.updatedAt);

  const after = (await server.request("/api/posts/bangwan-sanbu")).data.post;
  assert.equal(after.title, before.title);
  assert.equal(after.updatedAt, before.updatedAt);
});

test("a failed create leaves no half-saved post behind", async () => {
  const count = (await server.request("/api/admin/posts")).data.posts.length;
  const res = await server.request("/api/admin/posts", {
    method: "POST",
    form: htmlForm({ title: "没有正文的文章" }),
  });
  assert.equal(res.status, 400);
  assert.equal((await server.request("/api/admin/posts")).data.posts.length, count);
});

test("the admin list skips attachments; the post detail includes them", async () => {
  const listed = (await server.request("/api/admin/posts")).data.posts.find((post) => post.slug === "bendi-biji");
  assert.deepEqual(listed.draft?.assets ?? [], []);
  const detail = (await server.request(`/api/admin/posts/${listed.id}`)).data.post;
  assert.ok(detail.draft.assets.length > 0, "seed post bendi-biji ships with attachments");
});

test("rebuilding the search index keeps search results", async () => {
  const res = await server.request("/api/admin/search/reindex", { method: "POST" });
  assert.equal(res.status, 200);
  const published = (await server.request("/api/posts?limit=50")).data.total;
  assert.equal(res.data.indexed, published);
  const hits = await server.request(`/api/search?q=${encodeURIComponent("蓝鲸")}`);
  assert.equal(hits.data.total, 2);
});
