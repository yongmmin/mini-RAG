// 프롬프트 만들기: 검색된 조각에 [1][2][3] 번호를 붙여 [Material]로 만들고, system 규칙 + [Material] + [Question]을 messages로 묶는다.
// 데이터 흐름: SearchResult[] → context 문자열 → messages(system, user). 순수 함수만 둔다 (네트워크 없음).
import type { ChatCompletionContentPart, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { REFUSAL_PHRASE } from "../config.ts";
import type { SearchResult } from "../types.ts";

// system 메시지 = 모델이 지켜야 할 규칙. 답의 근거를 [Material]로 묶어 두어 환각(지어내기)을 줄이는 것이 목적.
// Phase 6에서 규칙을 빼 보며 비교하고, Phase 7은 거절 문구 "문서에서 찾을 수 없습니다"(config.ts REFUSAL_PHRASE)가 나왔는지 본다.
// 규칙 안에 실제 문서 내용을 예시로 쓰지 않는다 — 모델이 자료 대신 예시를 베껴 답할 수 있다.
// 모델에 주는 지시문은 영어로 쓴다 (Phase 10부터, NOTES Phase 10). 자료·질문·답·거절 문구는 한국어 그대로다.
export const SYSTEM_PROMPT = `You answer questions based on documents. Follow these rules strictly.
1. Use only the given [Material] as evidence. Do not add outside knowledge or guesses.
2. End every sentence with the number [n] of the material it is based on.
3. If the [Material] does not contain the answer, do not explain why. Your whole reply must be only this sentence, copied exactly: ${REFUSAL_PHRASE}
4. Answer in the same language as the question.`;

// 검색 결과 → "[1] 문서 제목 > 소제목\n본문" 블록들을 빈 줄로 이은 문자열. 번호 = 답변의 [n]이 가리킬 대상.
export function buildContext(results: SearchResult[]): string {
  return results.map(({ chunk }, i) => `[${i + 1}] ${chunk.text}`).join("\n\n");
}

// 검색된 이미지 조각의 원본 (Phase 10 B안). dataUrl = "data:image/png;base64,...".
export type SourceImage = { source: string; dataUrl: string };

// LLM에 보낼 messages. 순수 함수 (네트워크 없음) → 무엇이 모델에 들어가는지 테스트로 확인할 수 있다.
// images가 있으면 설명문만으로 답하지 않도록 원본 이미지를 함께 싣는다. 없으면 Phase 9까지와 똑같은 문자열 하나.
export function buildMessages(
  question: string,
  results: SearchResult[],
  images: SourceImage[] = [],
): ChatCompletionMessageParam[] {
  const text = `[Material]\n${buildContext(results)}\n\n[Question]\n${question}`;
  return [
    // system: 규칙만. 대화 내내 지켜야 할 "역할과 제약"을 담는 자리.
    { role: "system", content: SYSTEM_PROMPT },
    // user: 이번 질문에 쓸 [Material](번호 붙은 조각) + 질문 원문. 규칙 1·2가 말하는 [Material]과 [n]이 바로 이것.
    { role: "user", content: images.length === 0 ? text : [{ type: "text", text }, ...images.flatMap((image) => imageParts(results, image))] },
  ];
}

// 이미지 하나 → [안내 글, 이미지]. 안내 글이 "이 이미지는 [n] 설명문의 원본"이라고 이어 주어, 모델이 이미지에서 본 내용에도 [n]을 붙이게 한다.
function imageParts(results: SearchResult[], image: SourceImage): ChatCompletionContentPart[] {
  const refs = results.flatMap(({ chunk }, i) => (chunk.source === image.source ? [`[${i + 1}]`] : [])).join("");
  return [
    { type: "text", text: `Original image for ${refs} (${image.source})` },
    { type: "image_url", image_url: { url: image.dataUrl } },
  ];
}
