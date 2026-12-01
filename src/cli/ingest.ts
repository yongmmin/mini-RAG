// npm run ingest: docs/*.md 읽기 → 조각으로 자르기 → embedding(숫자 배열) → 색인 저장(index.json 또는 pgvector). 인자 해석·출력·종료 코드만 맡는다.
// --dry-run 이면 자르기까지만 하고 잘린 조각을 눈으로 확인한다 (파일 저장 없음. docs/에 이미지가 있으면 설명문을 만들려고 비전 모델은 부른다).
// Phase 10: docs/의 이미지(png·jpg)는 비전 모델이 쓴 설명문 문서가 되어 마크다운과 같은 길로 색인된다.
// 기본은 증분 색인(Phase 9): 이전 색인에서 내용이 같은 조각의 벡터를 재사용한다. --full 이면 전부 다시 embedding.
// 저장소는 STORE로 고른다 (Phase 11): json = index.json 통째로 쓰기, pgvector = 바뀐 행만 쓰기.
import { EMBED_MODEL } from "../config.ts";
import { IndexError, describeError } from "../errors.ts";
import { buildIndex, chunkDocuments, type IndexStats } from "../ingest/indexer.ts";
import { loadImages } from "../ingest/image.ts";
import { loadDocuments } from "../ingest/load.ts";
import { getStore, type Store } from "../store/index.ts";
import type { ChunkDraft, IndexFile, SourceDocument } from "../types.ts";

// 조각마다 한 줄: id | 머리말(문서 제목 > 소제목) | 본문 글자 수 | 본문 앞부분. 마지막에 총계와 파일별 개수.
function printChunks(chunks: ChunkDraft[]): void {
  const countBySource = new Map<string, number>();
  for (const chunk of chunks) {
    const header = chunk.text.slice(0, chunk.text.indexOf("\n")); // embedding 모델이 받는 바로 그 첫 줄
    const body = chunk.text.slice(chunk.text.indexOf("\n") + 1); // 머리말 첫 줄을 뗀 본문
    const preview = body.replace(/\s+/g, " ").slice(0, 50); // 줄바꿈을 공백으로 바꿔 한 줄에 보이게
    console.log(`${chunk.id.padEnd(18)} ${header}  (${body.length}자)  ${preview}…`);
    countBySource.set(chunk.source, (countBySource.get(chunk.source) ?? 0) + 1);
  }
  const perFile = [...countBySource].map(([source, count]) => `${source} ${count}`).join(", ");
  console.log(`\n총 ${chunks.length}개 조각 (${perFile})`);
}

// 마크다운 + 이미지 설명문. 이미지 설명이 실패하면 기존 색인을 건드리지 않고 끝낸다.
async function loadAll(): Promise<SourceDocument[]> {
  try {
    const images = await loadImages(undefined, undefined, (source, ms) =>
      console.log(`이미지 설명 ${source} (${(ms / 1000).toFixed(1)}초)`),
    );
    return [...loadDocuments(), ...images];
  } catch (err) {
    console.error(describeError(err)); // ChatError → CHAT_MODEL 기준 안내, IndexError(빈 설명) → 메시지 그대로
    process.exit(1);
  }
}

async function main(): Promise<void> {
  let store: Store;
  try {
    store = getStore();
  } catch (err) {
    console.error(describeError(err)); // STORE 값이 틀림
    process.exit(1);
  }
  const dryRun = process.argv.includes("--dry-run");
  // 이전 색인을 먼저 읽는다: pgvector가 꺼져 있으면 이미지 설명(수십 초)을 하기 전에 멈춘다. (--full은 이전 색인을 읽지 않으므로 저장할 때 알게 된다)
  const previous = dryRun || process.argv.includes("--full") ? undefined : await readPrevious(store.name, store.readPrevious);
  const docs = await loadAll();
  if (dryRun) {
    printChunks(chunkDocuments(docs));
    return;
  }

  const startedAt = performance.now();
  let result: { index: IndexFile; stats: IndexStats };
  try {
    result = await buildIndex(docs, {
      previous,
      onProgress: (done, total) => console.log(`embedding ${done}/${total}`),
    });
  } catch (err) {
    // 여기서 끝내므로 아래 writeIndex에 닿지 않는다 → 기존 색인은 그대로 남는다.
    console.error(describeError(err)); // IndexError(조각 0개 등)는 메시지 그대로, Ollama 에러는 원인 + 해결 명령
    process.exit(1);
  }

  // 모든 배치가 성공한 뒤 한 번만 저장. json은 통째로 다시 쓰고(지워진 조각은 여기서 빠진다), pgvector는 바뀐 행만 쓴다.
  const { index, stats } = result;
  let rows: { upserted: number; removed: number } | undefined;
  try {
    // 재사용한 벡터가 하나도 없으면(처음·--full·모델 변경) 글이 같아도 벡터가 새것이므로 전부 다시 쓴다.
    rows = await store.writeIndex(index, { rewriteAll: !previous || previous.embedModel !== EMBED_MODEL });
  } catch (err) {
    console.error(describeError(err)); // pgvector 연결·쓰기 실패 (트랜잭션이라 이전 색인은 그대로)
    process.exit(1);
  }

  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.log(`재사용 ${stats.reused} · 새로 embedding ${stats.embedded} · 삭제 ${stats.removed}`);
  if (rows) console.log(`쓴 행: upsert ${rows.upserted} · delete ${rows.removed} (그대로 둔 행 ${index.chunks.length - rows.upserted})`);
  console.log(`\n${index.chunks.length}개 조각, ${index.dimensions}차원, ${seconds}초 → ${store.name}`);
}

// 이전 색인: 재사용할 벡터의 출처. 없거나 깨졌거나 모델이 다르면 전부 다시 embedding한다 (이유를 한 줄 알린다).
async function readPrevious(name: string, read: () => Promise<IndexFile | undefined>): Promise<IndexFile | undefined> {
  let previous: IndexFile | undefined;
  try {
    previous = await read();
    if (previous && !Array.isArray(previous.chunks)) throw new Error("chunks가 없다"); // JSON은 맞는데 모양이 다른 파일
  } catch (err) {
    // pgvector에 연결할 수 없으면 embedding을 다 해도 저장할 곳이 없다 → 여기서 멈춘다.
    if (err instanceof IndexError) {
      console.error(err.message);
      process.exit(1);
    }
    console.log(`${name}을 읽을 수 없다 → 전부 다시 embedding`);
    return undefined;
  }
  if (previous && previous.embedModel !== EMBED_MODEL) {
    console.log(`embedding 모델이 바뀌었다 (${previous.embedModel} → ${EMBED_MODEL}) → 전부 다시 embedding`);
  }
  return previous;
}

await main();
