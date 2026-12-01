// 저장소 (Phase 11): 색인을 Postgres + pgvector 표에 두고, 벡터 검색을 DB 안에서 SQL로 한다.
// index.json과 같은 IndexFile 모양으로 읽고 쓴다 → ingest의 증분 판단(planIndex)·keyword·hybrid는 저장소를 모른다.
// 데이터 흐름: 쓰기 = IndexFile → (이전 행과 비교) → 바뀐 행만 INSERT/UPDATE, 사라진 행 DELETE
//              검색 = 질문 벡터 → SQL ORDER BY embedding <=> 질문 LIMIT k → 상위 k행만 Node로 돌아온다
import pg from "pg";
import { EMBED_MODEL, PG_URL } from "../config.ts";
import { IndexError } from "../errors.ts";
import type { IndexFile, IndexedChunk, SearchResult } from "../types.ts";
import { checkEmbedModel } from "./json-store.ts";

// 연결 풀. allowExitOnIdle: 쿼리가 끝나고 할 일이 없으면 CLI 프로세스가 연결 때문에 멈춰 있지 않고 끝난다.
const pool = new pg.Pool({ connectionString: PG_URL, allowExitOnIdle: true });

// 표 두 개. chunks = index.json의 chunks 배열 한 줄 = 한 행. index_meta = 나머지(모델 이름·차원·만든 시각) 한 행.
// embedding을 vector(1024)가 아니라 vector로 두는 것은 EMBED_MODEL을 바꾸면 차원도 바뀔 수 있어서다 (이 표에는 ANN 색인을 걸지 않는다).
const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS chunks (
  id        text PRIMARY KEY,
  position  int  NOT NULL,
  source    text NOT NULL,
  heading   text NOT NULL,
  text      text NOT NULL,
  hash      text NOT NULL,
  embedding vector NOT NULL
);
CREATE TABLE IF NOT EXISTS index_meta (
  one         boolean PRIMARY KEY DEFAULT true CHECK (one),
  embed_model text NOT NULL,
  dimensions  int  NOT NULL,
  created_at  text NOT NULL
);`;

let ready: Promise<unknown> | undefined;

// 쿼리 하나. 처음 한 번 표를 만들고, pg 에러는 IndexError로 바꾼다 (그대로 두면 describeError가 "Ollama 연결 불가"로 잘못 안내한다).
async function query<R extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<pg.QueryResult<R>> {
  try {
    ready ??= pool.query(SCHEMA);
    await ready;
    return await pool.query<R>(sql, params);
  } catch (err) {
    ready = undefined;
    throw toIndexError(err);
  }
}

function toIndexError(err: unknown): IndexError {
  const code = (err as { code?: string })?.code;
  // 주소에 비밀번호가 들어 있으면 가린다 (PG_URL을 직접 바꿔 쓰는 경우)
  const url = PG_URL.replace(/\/\/([^:/@]+):.*@/, "//$1:***@"); // 마지막 @까지: 비밀번호에 @가 있어도 가린다
  if (code === "ECONNREFUSED") return new IndexError(`Postgres(pgvector)에 연결할 수 없다 (${url}). 실행: docker compose up -d`);
  return new IndexError(`pgvector 요청 실패: ${err instanceof Error ? err.message : String(err)}`);
}

// number[] → pgvector가 읽는 글자 '[0.1,0.2,...]'. 반대로 읽을 때도 같은 글자가 오므로 JSON.parse로 되돌린다.
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

type ChunkRow = { id: string; source: string; heading: string; text: string; hash: string; embedding: string };

function toChunk(row: ChunkRow): IndexedChunk {
  return { id: row.id, source: row.source, heading: row.heading, text: row.text, hash: row.hash, embedding: JSON.parse(row.embedding) };
}

// 순수 함수: 이전 행과 새 조각을 비교해 무엇을 쓸지 정한다. 같은 id에 hash·순서가 그대로면 건드리지 않는다.
// id는 "파일 안 순번"이라 앞에 섹션이 끼면 밀린다 → 그 행들은 다시 쓴다 (embedding은 Phase 9가 재사용하므로 다시 만들지 않는다).
// rewriteAll: 벡터를 전부 새로 만든 경우(모델 변경·--full). hash(글)는 같아도 벡터가 바뀌었으므로 모든 행을 다시 쓴다.
export function diffRows(
  previous: { id: string; hash: string; position: number }[],
  current: { id: string; hash: string; position: number }[],
  rewriteAll = false,
): { upsert: string[]; remove: string[] } {
  const before = new Map(previous.map((row) => [row.id, row]));
  const now = new Set(current.map((row) => row.id));
  const changed = (row: { id: string; hash: string; position: number }) =>
    rewriteAll || before.get(row.id)?.hash !== row.hash || before.get(row.id)?.position !== row.position;
  return {
    upsert: current.filter(changed).map((row) => row.id),
    remove: previous.filter((row) => !now.has(row.id)).map((row) => row.id),
  };
}

// 이전 색인 (ingest의 증분 판단용, 모델 검사 없음). 아직 한 번도 쓰지 않았으면 undefined.
export async function readIndexFile(): Promise<IndexFile | undefined> {
  const meta = await query<{ embed_model: string; dimensions: number; created_at: string }>("SELECT * FROM index_meta");
  if (meta.rowCount === 0) return undefined;
  const rows = await query<ChunkRow>("SELECT id, source, heading, text, hash, embedding::text AS embedding FROM chunks ORDER BY position");
  const { embed_model, dimensions, created_at } = meta.rows[0];
  return { embedModel: embed_model, dimensions, createdAt: created_at, chunks: rows.rows.map(toChunk) };
}

// 검색용: 없거나 모델이 다르면 IndexError (json-store의 readIndex와 같은 안내).
export async function readIndex(): Promise<IndexFile> {
  const index = await readIndexFile();
  if (!index) throw new IndexError("pgvector에 색인이 없다. 먼저 색인을 만든다: STORE=pgvector npm run ingest");
  checkEmbedModel(index.embedModel, EMBED_MODEL, "pgvector 색인", "STORE=pgvector npm run ingest");
  return index;
}

// 모델 검사만 (벡터 검색은 조각 전체를 읽지 않는다).
export async function checkModel(): Promise<void> {
  const meta = await query<{ embed_model: string }>("SELECT embed_model FROM index_meta");
  if (meta.rowCount === 0) throw new IndexError("pgvector에 색인이 없다. 먼저 색인을 만든다: STORE=pgvector npm run ingest");
  checkEmbedModel(meta.rows[0].embed_model, EMBED_MODEL, "pgvector 색인", "STORE=pgvector npm run ingest");
}

// 쓰기: 한 트랜잭션 안에서 바뀐 행만. 중간에 실패하면 ROLLBACK → 이전 색인이 그대로 남는다 (index.json을 안 건드리는 것과 같은 약속).
// 저장된 모델과 지금 모델이 다르면 호출한 쪽이 rewriteAll을 빠뜨려도 전부 다시 쓴다 (옛 모델 벡터에 새 모델 이름표가 붙지 않게).
export async function writeIndex(index: IndexFile, { rewriteAll = false }: { rewriteAll?: boolean } = {}): Promise<{ upserted: number; removed: number }> {
  const previous = await query<{ id: string; hash: string; position: number }>("SELECT id, hash, position FROM chunks");
  const meta = await query<{ embed_model: string }>("SELECT embed_model FROM index_meta");
  const modelChanged = meta.rowCount !== 0 && meta.rows[0].embed_model !== index.embedModel;
  const current = index.chunks.map((chunk, position) => ({ id: chunk.id, hash: chunk.hash!, position }));
  const { upsert, remove } = diffRows(previous.rows, current, rewriteAll || modelChanged);
  const toWrite = new Set(upsert);

  const client = await pool.connect().catch((err) => Promise.reject(toIndexError(err)));
  try {
    await client.query("BEGIN");
    if (remove.length > 0) await client.query("DELETE FROM chunks WHERE id = ANY($1)", [remove]);
    for (const [position, chunk] of index.chunks.entries()) {
      if (!toWrite.has(chunk.id)) continue;
      await client.query(
        `INSERT INTO chunks (id, position, source, heading, text, hash, embedding) VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
         ON CONFLICT (id) DO UPDATE SET position = $2, source = $3, heading = $4, text = $5, hash = $6, embedding = $7::vector`,
        [chunk.id, position, chunk.source, chunk.heading, chunk.text, chunk.hash, toVectorLiteral(chunk.embedding)],
      );
    }
    await client.query(
      `INSERT INTO index_meta (embed_model, dimensions, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (one) DO UPDATE SET embed_model = $1, dimensions = $2, created_at = $3`,
      [index.embedModel, index.dimensions, index.createdAt],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw toIndexError(err);
  } finally {
    client.release();
  }
  return { upserted: upsert.length, removed: remove.length };
}

// 벡터 검색을 DB 안에서: <=> = cosine 거리(1 - cosine 유사도). 그래서 점수는 1 - 거리, 정렬은 거리 오름차순.
// 이 작은 표에는 ANN 색인이 없으므로 DB도 전부 비교한다 (정확 검색). 차이는 "비교를 Node가 아니라 DB가 한다"와 "상위 k행만 돌아온다".
export async function searchVector(vector: number[], topK: number): Promise<SearchResult[]> {
  const result = await query<ChunkRow & { score: number }>(
    `SELECT id, source, heading, text, hash, embedding::text AS embedding, 1 - (embedding <=> $1::vector) AS score
     FROM chunks ORDER BY embedding <=> $1::vector LIMIT $2`,
    [toVectorLiteral(vector), topK],
  );
  return result.rows.map((row) => ({ score: row.score, chunk: toChunk(row) }));
}
