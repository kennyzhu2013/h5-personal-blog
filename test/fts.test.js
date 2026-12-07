import test from "node:test";
import assert from "node:assert/strict";
import { buildMatchQuery, buildSnippet, tokenize, tokenizeToList } from "../server/fts.js";

test("tokenizeToList splits CJK per character and keeps Latin words", () => {
  assert.deepEqual(
    tokenizeToList("本地笔记 SQLite FTS5 don't 日本語カナ 한국"),
    ["本", "地", "笔", "记", "sqlite", "fts5", "don't", "日", "本", "語", "カ", "ナ", "한", "국"]
  );
});

test("tokenizeToList drops punctuation and whitespace", () => {
  assert.deepEqual(tokenizeToList("，。！？  --- ..."), []);
  assert.equal(tokenize("你好，World!"), "你 好 world");
});

test("buildMatchQuery turns CJK words into adjacent-character phrases", () => {
  assert.equal(buildMatchQuery("本地笔记"), '"本 地 笔 记"');
});

test("buildMatchQuery uses prefix match for Latin words of two or more letters", () => {
  assert.equal(buildMatchQuery("sqlite"), "sqlite*");
  assert.equal(buildMatchQuery("a"), '"a"');
});

test("buildMatchQuery joins keywords with AND and caps at 8 keywords", () => {
  assert.equal(buildMatchQuery("笔记 sqlite"), '"笔 记" AND sqlite*');
  const many = Array.from({ length: 12 }, (_, i) => `w${i}x`).join(" ");
  assert.equal(buildMatchQuery(many).split(" AND ").length, 8);
});

test("buildMatchQuery never emits raw FTS syntax from user input", () => {
  assert.equal(buildMatchQuery('"x'), '"x"');
  assert.equal(buildMatchQuery("OR NOT ( )"), "or* AND not*");
  assert.equal(buildMatchQuery("   "), "");
  assert.equal(buildMatchQuery("！？"), "");
});

test("buildSnippet highlights the first hit with surrounding context", () => {
  assert.deepEqual(buildSnippet("我把笔记从云端搬回本地之后，发现文件夹比同步更可靠。", "本地"), [
    { text: "我把笔记从云端搬回", hit: false },
    { text: "本地", hit: true },
    { text: "之后，发现文件夹比同步更可靠。", hit: false },
  ]);
});

test("buildSnippet adds ellipses when the hit is deep in long text", () => {
  const text = `${"前".repeat(100)}关键词${"后".repeat(100)}`;
  const segments = buildSnippet(text, "关键词");
  assert.equal(segments[0].text, "…");
  assert.equal(segments.at(-1).text, "…");
  assert.ok(segments.some((segment) => segment.hit && segment.text === "关键词"));
});

test("buildSnippet falls back to a plain preview when nothing matches", () => {
  assert.deepEqual(buildSnippet("abc", "zzz"), [{ text: "abc", hit: false }]);
  assert.deepEqual(buildSnippet("", "x"), []);
});
