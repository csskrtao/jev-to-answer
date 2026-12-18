import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("主站四个问答接口都携带会话与分类字段", () => {
  for (const endpoint of ["/api/book/options", "/api/book/decide", "/api/book/follow-up", "/api/book/rewrite"]) {
    const start = source.indexOf(`api("${endpoint}"`);
    assert.notEqual(start, -1, endpoint);
    const bodyEnd = source.indexOf("signal:", start);
    const body = source.slice(start, bodyEnd);
    assert.match(body, /conversationId/, endpoint);
    assert.match(body, /category:/, endpoint);
  }
});

test("版本 ID 在首问复用、补充和重写时建立父子关系", () => {
  const initial = source.slice(source.indexOf("state.pending = {"), source.indexOf("state.current = null", source.indexOf("state.pending = {")));
  assert.match(initial, /conversationId:\s*createConversationId\(\)/);
  assert.match(initial, /versionId:\s*createConversationId\(\)/);
  const supplement = source.slice(source.indexOf("state.pending = {", source.indexOf("async function askSupplement")), source.indexOf("await runJourney", source.indexOf("async function askSupplement")));
  assert.match(supplement, /conversationId:\s*state\.current\.conversationId/);
  assert.match(supplement, /versionId:\s*createConversationId\(\)/);
  assert.match(supplement, /parentVersionId:\s*state\.current\.versionId/);
  const rewrite = source.slice(source.indexOf("async function rewriteAnswer"), source.indexOf("function validFollowups"));
  assert.match(rewrite, /versionId:\s*createConversationId\(\)/);
  assert.match(rewrite, /parentVersionId:\s*state\.current\.versionId/);
});

test("会话 UUID 实现优先 randomUUID，并用 getRandomValues 构造 v4 备用值", () => {
  const helper = source.slice(source.indexOf("const createConversationId"), source.indexOf("const isConversationId"));
  assert.match(helper, /crypto\?\.randomUUID/);
  assert.match(helper, /crypto\?\.getRandomValues/);
  assert.match(helper, /\| 0x40/);
  assert.match(helper, /\| 0x80/);
  assert.doesNotMatch(helper, /Math\.random\s*\(/);
});
