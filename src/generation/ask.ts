// 답 생성: 질문 → search()로 관련 조각 찾기 → prompt.ts로 messages 만들기 → chat()으로 LLM에 보내기 → 답 문자열.
// 데이터 흐름: 질문 → SearchResult[] → messages(system, user) → POST /v1/chat/completions → 답 문자열.
import { TOP_K } from "../config.ts";
import { ChatError, IndexError } from "../errors.ts";
import { imageDataUrl, imageMime } from "../ingest/image.ts";
import { chat } from "../llm.ts";
import { search } from "../retrieval/search.ts";
import type { SearchResult } from "../types.ts";
import { buildMessages, type SourceImage } from "./prompt.ts";

// CLI와 Phase 7(eval)이 재사용하는 진입점. process.exit 하지 않고 에러는 throw 한다.
// withImages(Phase 10 B안): 이미지 설명문 조각이 검색되면 원본 이미지도 함께 보낸다. false면 설명문만 보고 답한다 (비교용).
export async function ask(
  question: string,
  { topK = TOP_K, withImages = true }: { topK?: number; withImages?: boolean } = {},
): Promise<{ results: SearchResult[]; answer: string; images: string[] }> {
  const results = await search(question, { topK }); // 1단계 검색: 에러는 그대로 위로 (IndexError 또는 embedding 에러)
  const images = withImages ? sourceImages(results) : [];

  // 2단계 생성: 에러를 ChatError로 감싸 "생성 단계에서 났다"는 표시를 남긴다 (원래 에러는 cause에).
  try {
    const answer = await chat(buildMessages(question, results, images));
    return { results, answer, images: images.map((image) => image.source) };
  } catch (err) {
    throw new ChatError("답 생성 실패", { cause: err });
  }
}

// 검색 결과 중 이미지에서 나온 조각의 원본을 중복 없이 읽는다 (설명문이 여러 조각으로 잘려도 이미지는 한 번).
function sourceImages(results: SearchResult[]): SourceImage[] {
  const sources = [...new Set(results.map(({ chunk }) => chunk.source).filter((source) => imageMime(source)))];
  return sources.map((source) => {
    try {
      return { source, dataUrl: imageDataUrl(source) };
    } catch {
      // 색인한 뒤 docs/에서 이미지를 지우거나 옮긴 경우. 모델 에러로 안내되지 않게 색인 문제로 알린다.
      throw new IndexError(`원본 이미지를 읽을 수 없다: docs/${source}. npm run ingest로 색인을 다시 만든다`);
    }
  });
}
