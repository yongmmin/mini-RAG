// 저장소 고르기 (Phase 11): STORE 값에 따라 index.json(json-store) 또는 Postgres(pg-store) 하나를 쓴다.
// 위층(검색·평가·ingest)은 이 파일만 부른다 → 저장소를 바꿔도 위층 코드는 그대로다.
import { STORE } from "../config.ts";
import { IndexError } from "../errors.ts";
import type { IndexFile, IndexedChunk, SearchResult } from "../types.ts";
import * as json from "./json-store.ts";
import * as pgvector from "./pg-store.ts";

export type Store = {
  name: string; // 출력용: 어디에 저장됐나
  readPrevious(): Promise<IndexFile | undefined>; // ingest 증분 판단용 (모델 검사 없음)
  checkModel(): Promise<void>; // 검색 전: 색인이 있고 같은 embedding 모델인가
  loadChunks(): Promise<IndexedChunk[]>; // keyword·hybrid·(json의) vector: 조각 전체
  // json은 통째로 쓰므로 행 수가 없다. rewriteAll: 벡터를 전부 새로 만들었을 때(모델 변경·--full·이전 색인 없음)
  writeIndex(index: IndexFile, options?: { rewriteAll?: boolean }): Promise<{ upserted: number; removed: number } | undefined>;
  searchVector?(vector: number[], topK: number): Promise<SearchResult[]>; // 저장소가 벡터 검색을 직접 할 수 있으면 맡긴다
};

const STORES: Record<string, Store> = {
  json: {
    name: "index.json",
    readPrevious: async () => json.readIndexFile(),
    checkModel: async () => void json.readIndex(),
    loadChunks: async () => json.readIndex().chunks,
    writeIndex: async (index) => void json.writeIndex(index),
  },
  pgvector: {
    name: "pgvector",
    readPrevious: pgvector.readIndexFile,
    checkModel: pgvector.checkModel,
    loadChunks: async () => (await pgvector.readIndex()).chunks,
    writeIndex: pgvector.writeIndex,
    searchVector: pgvector.searchVector,
  },
};

export function getStore(name = STORE): Store {
  const store = STORES[name];
  if (!store) throw new IndexError(`STORE='${name}'은 없다. json 또는 pgvector`);
  return store;
}
