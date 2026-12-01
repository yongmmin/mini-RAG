// 답 생성의 순수 부분만 테스트한다: 자료(context) 번호 붙이기, messages 구성. 네트워크 호출 없음 (LLM을 부르지 않는다).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SearchResult } from "../types.ts";
import { SYSTEM_PROMPT, buildContext, buildMessages } from "./prompt.ts";

// 테스트용 검색 결과: text는 실제 색인처럼 "문서 제목 > 소제목" 머리말로 시작한다.
function fakeResult(id: string, text: string): SearchResult {
  return { score: 0.5, chunk: { id, source: `${id}.md`, heading: id, text, embedding: [] } };
}

const results = [
  fakeResult("a", "관측 예약 > 예약 취소\n관측 시작 1시간 전까지 취소할 수 있다."),
  fakeResult("b", "계정 > 로그인\n5번 틀리면 잠긴다."),
];

test("buildContext: 조각마다 [1], [2] 번호를 붙이고 본문을 그대로 넣는다", () => {
  const context = buildContext(results);
  assert.equal(
    context,
    "[1] 관측 예약 > 예약 취소\n관측 시작 1시간 전까지 취소할 수 있다.\n\n[2] 계정 > 로그인\n5번 틀리면 잠긴다.",
  );
});

test("buildMessages: system 메시지에 PLAN의 3규칙 + 답 언어 규칙이 들어 있다", () => {
  const [system] = buildMessages("질문", results);
  assert.equal(system.role, "system");
  assert.equal(system.content, SYSTEM_PROMPT);
  assert.match(SYSTEM_PROMPT, /only the given \[Material\]/); // 규칙 1: 자료만 근거
  assert.match(SYSTEM_PROMPT, /every sentence/); // 규칙 2: 문장마다 [n]
  assert.match(SYSTEM_PROMPT, /\[n\]/);
  assert.ok(SYSTEM_PROMPT.includes("문서에서 찾을 수 없습니다")); // 규칙 3: 정확한 거절 문구
  assert.match(SYSTEM_PROMPT, /same language as the question/); // 규칙 4: 지시는 영어여도 답은 질문의 언어로
});

test("buildMessages: user 메시지에 [Material], 모든 조각, [Question], 질문 원문이 들어 있다", () => {
  const question = "예약을 언제까지 취소할 수 있어?";
  const [, user] = buildMessages(question, results);
  assert.equal(user.role, "user");
  assert.equal(user.content, `[Material]\n${buildContext(results)}\n\n[Question]\n${question}`);
  for (const { chunk } of results) assert.ok(String(user.content).includes(chunk.text));
});

test("buildMessages: 원본 이미지가 있으면 user에 [같은 text, 'Original image for [n]' 안내, 이미지] 순서로 싣는다", () => {
  const withImage = [...results, { score: 0.4, chunk: { id: "s.png#0", source: "s.png", heading: "이미지 설명", text: "이미지: s.png > 이미지 설명\n흐름도", embedding: [] } }];
  const [, user] = buildMessages("질문", withImage, [{ source: "s.png", dataUrl: "data:image/png;base64,AAA" }]);
  assert.deepEqual(user.content, [
    { type: "text", text: `[Material]\n${buildContext(withImage)}\n\n[Question]\n질문` }, // 설명문도 그대로 [3]으로 들어간다
    { type: "text", text: "Original image for [3] (s.png)" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
  ]);
});
