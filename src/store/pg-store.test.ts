// pg-store의 순수 부분만: 쓸 행 고르기(diffRows), 벡터 → pgvector 글자. DB 없이 돈다 (연결은 쿼리할 때만 연다).
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffRows, toVectorLiteral } from "./pg-store.ts";

const row = (id: string, hash: string, position: number) => ({ id, hash, position });

test("toVectorLiteral: pgvector가 읽는 '[a,b,c]' 글자, JSON.parse로 그대로 되돌아온다", () => {
  assert.equal(toVectorLiteral([0.5, -1, 2e-7]), "[0.5,-1,2e-7]");
  assert.deepEqual(JSON.parse(toVectorLiteral([0.5, -1, 2e-7])), [0.5, -1, 2e-7]);
});

test("diffRows: 그대로면 아무 행도 쓰지 않는다", () => {
  const rows = [row("a.md#0", "h1", 0), row("a.md#1", "h2", 1)];
  assert.deepEqual(diffRows(rows, rows), { upsert: [], remove: [] });
});

test("diffRows: 처음이면 전부 upsert", () => {
  assert.deepEqual(diffRows([], [row("a.md#0", "h1", 0)]), { upsert: ["a.md#0"], remove: [] });
});

test("diffRows: 한 조각 글이 바뀌면 그 행만", () => {
  const before = [row("a.md#0", "h1", 0), row("a.md#1", "h2", 1)];
  const after = [row("a.md#0", "h1", 0), row("a.md#1", "h2-new", 1)];
  assert.deepEqual(diffRows(before, after), { upsert: ["a.md#1"], remove: [] });
});

test("diffRows: 맨 앞에 섹션이 끼면 id가 밀려 뒤 행을 다 다시 쓰고, 맨 끝 id가 새로 생긴다", () => {
  const before = [row("a.md#0", "h1", 0), row("a.md#1", "h2", 1)];
  const after = [row("a.md#0", "new", 0), row("a.md#1", "h1", 1), row("a.md#2", "h2", 2)];
  assert.deepEqual(diffRows(before, after), { upsert: ["a.md#0", "a.md#1", "a.md#2"], remove: [] });
});

test("diffRows: 섹션이 지워지면 사라진 id는 delete, 순서가 바뀐 행은 upsert", () => {
  const before = [row("a.md#0", "h1", 0), row("a.md#1", "h2", 1), row("b.md#0", "h3", 2)];
  const after = [row("a.md#0", "h2", 0), row("b.md#0", "h3", 1)];
  assert.deepEqual(diffRows(before, after), { upsert: ["a.md#0", "b.md#0"], remove: ["a.md#1"] });
});

test("diffRows: rewriteAll(모델 변경·--full)이면 글이 같아도 모든 행을 다시 쓴다", () => {
  const rows = [row("a.md#0", "h1", 0), row("a.md#1", "h2", 1)];
  assert.deepEqual(diffRows(rows, rows, true), { upsert: ["a.md#0", "a.md#1"], remove: [] });
});
