// 이미지 입구(Phase 10): 이미지 파일 → 비전 모델(gemma3)이 쓴 설명문 → 마크다운과 같은 SourceDocument.
// RAG 뒷단(자르기·embedding·검색)은 글만 안다. 그래서 이미지는 여기서 글이 되고, 뒤 단계는 하나도 바뀌지 않는다.
// 비전 호출도 새 API가 아니다: 같은 chat()(/v1/chat/completions)에 이미지를 data URL로 함께 실어 보낼 뿐이다.
import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { DOCS_DIR } from "../config.ts";
import { ChatError, IndexError } from "../errors.ts";
import { chat } from "../llm.ts";
import type { SourceDocument } from "../types.ts";

// 확장자 → mime. gemma3(Ollama)가 받는 png·jpeg만 다룬다.
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

// 이 source(파일 이름)가 이미지면 mime, 아니면 undefined. ask가 "이 조각은 이미지에서 왔나?"를 판단할 때도 쓴다.
export function imageMime(source: string): string | undefined {
  return IMAGE_TYPES[extname(source).toLowerCase()];
}

// 이미지 파일 → "data:image/png;base64,..." 문자열. 이미지를 JSON 요청 본문에 글자로 실어 보내는 방법이다.
export function imageDataUrl(source: string, dir = DOCS_DIR): string {
  return `data:${imageMime(source)};base64,${readFileSync(join(dir, source)).toString("base64")}`;
}

// 비전 모델에 주는 지시 (모델에 주는 지시문은 영어로 쓴다 — 언어·예시 목록별 비교는 NOTES Phase 10). 설명문이 곧 검색·답의 근거가 되므로, 무엇을 꼭 글로 남길지 정한다.
// 이미지 종류의 예시 목록("흐름도, 표, …")은 넣지 않는다: 한국어 첫 버전에서 gemma3가 첫 예시를 베껴 표를 "흐름도"라 부르고 대역 칸을 빠뜨렸다 (NOTES Phase 10).
// 설명문은 한국어로 받는다: 질문이 한국어이고, keyword 검색(bigram)은 글자가 같아야 맞는다.
// 제목(#)을 쓰지 말라는 것은 chunkMarkdown이 "## "를 섹션 경계로 자르기 때문이다.
const DESCRIBE_PROMPT = `Turn this image into a text description for document search.
1. Say what kind of image it is.
2. Summarize in one or two sentences what the image shows.
3. Describe its structure and relationships in sentences: what connects to what, and the condition written next to each arrow. For a table, give every cell value of every row.
4. Copy all text and numbers in the image exactly as written, without translating them.
5. Do not add anything that is not visible in the image.
Write the description in Korean, as plain paragraphs. Do not use markdown headings (#).`;

// 이미지 하나 → 설명문. HTTP POST /v1/chat/completions 한 번 (user content = [지시 글, 이미지]).
async function describeImage(dataUrl: string): Promise<string> {
  try {
    return await chat([
      {
        role: "user",
        content: [
          { type: "text", text: DESCRIBE_PROMPT },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ]);
  } catch (err) {
    // ChatError로 감싸야 describeError가 embedding 모델이 아니라 CHAT_MODEL 이름으로 안내한다.
    throw new ChatError("이미지 설명 실패", { cause: err });
  }
}

// dir 안의 이미지를 이름순으로 설명문 문서로 바꾼다. 하나씩 차례로 부른다 (작은 로컬 모델에 동시에 보내지 않는다).
// describe는 테스트에서 가짜로 바꿔 끼운다 (Ollama 없이 모양만 확인). onDescribed: 이미지마다 걸린 시간을 cli가 출력한다.
export async function loadImages(
  dir = DOCS_DIR,
  describe: (dataUrl: string) => Promise<string> = describeImage,
  onDescribed?: (source: string, ms: number) => void,
): Promise<SourceDocument[]> {
  const files = readdirSync(dir).filter((name) => imageMime(name)).sort();
  const docs: SourceDocument[] = [];
  for (const source of files) {
    const startedAt = performance.now();
    const description = (await describe(imageDataUrl(source, dir))).trim();
    onDescribed?.(source, performance.now() - startedAt);
    // 빈 설명이면 아래 문서에 본문이 없어 chunkMarkdown이 빈 섹션으로 버린다 → 이미지가 조용히 사라지므로 여기서 멈춘다.
    if (!description) throw new IndexError(`이미지 설명이 비었다: ${source}. 비전 모델 응답을 확인한다`);
    // "# 제목" + "## 소제목" 모양으로 만들어 조각 머리말이 "이미지: x.png > 이미지 설명"이 되게 한다.
    docs.push({ source, text: `# 이미지: ${source}\n\n## 이미지 설명\n\n${description}` });
  }
  return docs;
}
