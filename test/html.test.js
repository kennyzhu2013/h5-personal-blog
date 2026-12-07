import test from "node:test";
import assert from "node:assert/strict";
import { buildArticleDocument, compactText, estimateReadingMinutes } from "../server/html.js";

function darkModeOf(raw) {
  return buildArticleDocument(raw, { theme: "dark" }).match(/<html[^>]*data-dark="([a-z]+)"/)[1];
}

test("estimateReadingMinutes: ~400 CJK chars or ~200 words per minute, at least 1", () => {
  assert.equal(estimateReadingMinutes(""), 0);
  assert.equal(estimateReadingMinutes("字"), 1);
  assert.equal(estimateReadingMinutes("字".repeat(800)), 2);
  assert.equal(estimateReadingMinutes("word ".repeat(450)), 3);
});

test("compactText ignores scripts and styles", () => {
  assert.equal(
    compactText("<style>p{color:red}</style><p>正文  内容</p><script>alert(1)</script>"),
    "正文 内容"
  );
});

test("dark mode: articles without their own colors are recolored", () => {
  assert.equal(darkModeOf("<p>plain</p>"), "auto");
  assert.equal(darkModeOf("<style>p { margin: 0 }</style><p>x</p>"), "auto");
});

test("dark mode: author colors, inline colors or linked styles keep the light sheet", () => {
  assert.equal(darkModeOf("<style>.box{background:#fff}</style><p>x</p>"), "paper");
  assert.equal(darkModeOf('<p style="color: #333">x</p>'), "paper");
  assert.equal(darkModeOf('<link rel="stylesheet" href="style.css"><p>x</p>'), "paper");
  assert.equal(darkModeOf('<table bgcolor="#fff"><tr><td>x</td></tr></table>'), "paper");
});

test("dark mode: <meta name=color-scheme> overrides the heuristic", () => {
  assert.equal(
    darkModeOf('<meta name="color-scheme" content="light dark"><style>.box{background:#fff}</style>'),
    "auto"
  );
  assert.equal(darkModeOf('<meta name="color-scheme" content="light"><p>plain</p>'), "paper");
});

test("buildArticleDocument strips dangerous URLs, handlers and <base>", () => {
  const html = buildArticleDocument(
    '<base href="https://evil.example/"><a href="javascript:alert(1)" onclick="x()">a</a><img src="img/a.png" onerror="x()">'
  );
  assert.ok(!html.includes("javascript:"));
  assert.ok(!/onclick|onerror/.test(html));
  assert.ok(!html.includes("<base"));
  assert.ok(html.includes('src="img/a.png"'));
});
