// Phase 11 벤치마크: 정확 검색(전부 비교) vs 근사 검색(HNSW)의 속도와 recall을 실제 embedding으로 잰다.
// 실행: docker compose up -d && BENCH_GP_FILE=/경로/gp.csv npx tsx scripts/bench-vector.ts
//   BENCH_N(기본 10000): 표에 넣을 레코드 수 / 질문은 표에 넣지 않은 레코드 100개
// 데이터: 위성 GP CSV(Space-Track OMM 형식)를 앞에서부터 필요한 만큼만 읽는다 (큰 파일도 끝까지 읽지 않는다). 위성(NORAD)당 첫 레코드 하나.
// 데이터와 embedding은 DB(bench_* 표)에만 둔다 — 레포에는 들어가지 않는다. 같은 데이터면 두 번째 실행은 embedding을 건너뛴다.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import pg from "pg";
import { gpToText, parseCsvLine } from "../src/bench/gp.ts";
import { PG_URL } from "../src/config.ts";
import { recallAtK } from "../src/evaluation/score.ts";
import { embed } from "../src/llm.ts";
import { rankByKeyword } from "../src/retrieval/keyword.ts";
import { rankByVector } from "../src/retrieval/vector.ts";
import { toVectorLiteral as vec } from "../src/store/pg-store.ts";
import type { IndexedChunk } from "../src/types.ts";

const FILE = process.env.BENCH_GP_FILE ?? process.argv[2];
const N = Number(process.env.BENCH_N ?? 10000);
const QUERIES = 100;
const K = 10; // recall@10: 상위 10개 중 몇 개를 같이 찾았나
const EF_SEARCH = [10, 40, 100, 200]; // HNSW가 검색할 때 들여다보는 후보 수
const SIZES = [1000, N].filter((n, i, all) => n <= N && all.indexOf(n) === i);

if (!FILE) {
  console.error("사용법: BENCH_GP_FILE=/경로/gp.csv npx tsx scripts/bench-vector.ts");
  process.exit(1);
}

// CSV를 한 줄씩 읽다가 위성 N + QUERIES개가 모이면 멈춘다.
async function readRecords(limit: number): Promise<string[]> {
  const lines = createInterface({ input: createReadStream(FILE), crlfDelay: Infinity });
  let header: string[] | undefined;
  const seen = new Set<string>();
  const texts: string[] = [];
  for await (const line of lines) {
    const cells = parseCsvLine(line);
    if (!header) {
      header = cells;
      continue;
    }
    const record = Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ""]));
    if (!record.NORAD_CAT_ID || seen.has(record.NORAD_CAT_ID)) continue;
    seen.add(record.NORAD_CAT_ID);
    texts.push(gpToText(record));
    if (texts.length >= limit) break;
  }
  lines.close();
  return texts;
}

const p50 = (ms: number[]) => [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)];
const db = new pg.Client({ connectionString: PG_URL });

// 1) 데이터 → embedding → bench_all 표 (같은 글이면 다시 embedding하지 않는다)
async function loadData(texts: string[]): Promise<void> {
  await db.query(`CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE IF NOT EXISTS bench_all (id int PRIMARY KEY, text text NOT NULL, embedding vector(1024) NOT NULL)`);
  const cached = await db.query("SELECT count(*)::int AS n, (SELECT text FROM bench_all WHERE id = 0) AS first FROM bench_all");
  if (cached.rows[0].n === texts.length && cached.rows[0].first === texts[0]) {
    console.log(`embedding: 이미 있음 (${texts.length}건) → 건너뜀`);
    return;
  }
  await db.query("TRUNCATE bench_all");
  const startedAt = performance.now();
  for (let start = 0; start < texts.length; start += 64) {
    const batch = texts.slice(start, start + 64);
    const vectors = await embed(batch);
    const values = batch.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3}::vector)`).join(",");
    await db.query(`INSERT INTO bench_all VALUES ${values}`, batch.flatMap((text, i) => [start + i, text, vec(vectors[i])]));
    if ((start / 64) % 20 === 0) console.log(`embedding ${start + batch.length}/${texts.length}`);
  }
  const s = (performance.now() - startedAt) / 1000;
  console.log(`embedding ${texts.length}건: ${s.toFixed(0)}초 (초당 ${(texts.length / s).toFixed(0)}건)`);
}

type Row = { id: number; text: string; embedding: number[] };

// 한 번 미리 돌린 뒤(warm-up) 잰다: 첫 측정이 캐시 상태의 영향을 받지 않게 하는 예방이다 (효과를 따로 재지는 않았다).
async function timeQueries(sql: string, queries: Row[]): Promise<{ ms: number[]; ids: number[][] }> {
  for (const q of queries) await db.query(sql, [vec(q.embedding), K]);
  const ms: number[] = [];
  const ids: number[][] = [];
  for (const q of queries) {
    const t = performance.now();
    const result = await db.query(sql, [vec(q.embedding), K]);
    ms.push(performance.now() - t);
    ids.push(result.rows.map((row) => row.id));
  }
  return { ms, ids };
}

const SEARCH = "SELECT id FROM %T ORDER BY embedding <=> $1::vector LIMIT $2";

// 2) 크기 n마다: Node 전수 비교 / pg 정확 검색 / HNSW 만들기 / ef_search별 시간·recall
async function benchSize(n: number, queries: Row[]): Promise<void> {
  const table = `bench_${n}`;
  await db.query(`DROP TABLE IF EXISTS ${table}; CREATE TABLE ${table} AS SELECT * FROM bench_all WHERE id < ${n}`);
  const rows: Row[] = (await db.query(`SELECT id, text, embedding::text AS e FROM ${table}`)).rows.map((r) => ({ id: r.id, text: r.text, embedding: JSON.parse(r.e) }));
  console.log(`\n=== ${n.toLocaleString()}건 ===`);

  // index.json 방식: 전부 메모리에 올려 Node에서 cosine (json 저장소가 쓰는 rankByVector 그대로). 파일 크기는 조각 하나를 JSON으로 쓴 길이 × n.
  const chunks: IndexedChunk[] = rows.map((r) => ({ id: String(r.id), source: "gp", heading: "", text: r.text, embedding: r.embedding }));
  const jsonBytes = rows.slice(0, 100).reduce((sum, r) => sum + JSON.stringify({ id: r.id, text: r.text, embedding: r.embedding }).length, 0) / Math.min(100, rows.length) * n;
  const nodeMs: number[] = [];
  const exact: number[][] = [];
  for (const q of queries) {
    const t = performance.now();
    const top = rankByVector(q.embedding, chunks, K);
    nodeMs.push(performance.now() - t);
    exact.push(top.map((r) => Number(r.chunk.id)));
  }
  console.log(`Node 전수 비교 (index.json 방식): p50 ${p50(nodeMs).toFixed(2)}ms · JSON으로 저장하면 약 ${(jsonBytes / 1e6).toFixed(0)}MB`);

  const seq = await timeQueries(SEARCH.replace("%T", table), queries);
  const seqRecall = seq.ids.reduce((s, ids, i) => s + recallAtK(exact[i], ids), 0) / queries.length;
  console.log(`pg 정확 검색 (색인 없음): p50 ${p50(seq.ms).toFixed(2)}ms · Node 결과와 같은 비율 ${(seqRecall * 100).toFixed(1)}%`);

  let t = performance.now();
  await db.query(`CREATE INDEX ON ${table} USING hnsw (embedding vector_cosine_ops)`); // 기본값 m=16, ef_construction=64
  const buildS = (performance.now() - t) / 1000;
  // pg_table_size: 벡터(4KB)는 TOAST에 따로 저장되므로 pg_relation_size로 재면 빠진다 (실측 3MB vs 이 값)
  const size = (await db.query(`SELECT pg_table_size('${table}') AS t, pg_indexes_size('${table}') AS i`)).rows[0];
  console.log(`HNSW 만들기: ${buildS.toFixed(1)}초 · 표 ${(size.t / 1e6).toFixed(0)}MB · 색인 ${(size.i / 1e6).toFixed(0)}MB`);

  for (const ef of EF_SEARCH) {
    await db.query(`SET hnsw.ef_search = ${ef}`);
    const hnsw = await timeQueries(SEARCH.replace("%T", table), queries);
    const recall = hnsw.ids.reduce((s, ids, i) => s + recallAtK(exact[i], ids), 0) / queries.length;
    const worst = Math.min(...hnsw.ids.map((ids, i) => recallAtK(exact[i], ids)));
    // 색인을 쓸지는 플래너가 비용 추정으로 정한다: 1만 건 표에서 ef_search 10은 색인 경로 비용(910)이 전수 비교(692)보다 높아 전수 비교를, 40은 색인(355)을 골랐다 (EXPLAIN 실측).
    const plan = (await db.query(`EXPLAIN ${SEARCH.replace("%T", table)}`, [vec(queries[0].embedding), K])).rows.map((r) => r["QUERY PLAN"]).join(" ");
    const used = plan.includes("_embedding_idx") ? "HNSW 색인" : "전수 비교(Seq Scan)";
    console.log(`HNSW ef_search ${String(ef).padStart(3)}: p50 ${p50(hnsw.ms).toFixed(2)}ms · recall@${K} ${(recall * 100).toFixed(1)}% (가장 나쁜 질문 ${(worst * 100).toFixed(0)}%) · 실제 계획: ${used}`);
  }
  await db.query("RESET hnsw.ef_search");
}

// 3) 작은 표(16건)에 HNSW를 만들어도 DB가 쓰는가 (앱 색인 크기)
async function tinyPlan(queries: Row[]): Promise<void> {
  await db.query("DROP TABLE IF EXISTS bench_16; CREATE TABLE bench_16 AS SELECT * FROM bench_all WHERE id < 16; CREATE INDEX ON bench_16 USING hnsw (embedding vector_cosine_ops); ANALYZE bench_16");
  const plan = (await db.query(`EXPLAIN ${SEARCH.replace("%T", "bench_16")}`, [vec(queries[0].embedding), 3])).rows.map((r) => r["QUERY PLAN"]).join(" / ");
  console.log(`\n=== 16건 + HNSW ===\n계획: ${plan.slice(0, 160)}`);
}

// 4) 덤: 글 embedding은 숫자·코드를 어떻게 다루나 — 같은 질문을 vector(정확 검색)와 keyword(BM25)로
async function textVsKeyword(): Promise<void> {
  const questions = ["국제우주정거장", "NORAD 25544", "고도 550 km 근처를 도는 위성", "경사각 98도 태양동기궤도 위성", "러시아 로켓 동체"];
  const all = (await db.query("SELECT id, text, embedding::text AS e FROM bench_all WHERE id < $1", [N])).rows;
  const chunks: IndexedChunk[] = all.map((r) => ({ id: String(r.id), source: "gp", heading: "", text: r.text, embedding: [] }));
  console.log("\n=== 덤: vector vs keyword (상위 3개의 앞부분) ===");
  for (const question of questions) {
    const [q] = await embed([question]);
    // 색인이 없는 bench_all에서 찾는다 = 정확 검색. (HNSW 표에서 찾으면 그래프가 만들 때마다 달라 결과가 실행마다 바뀐다 — 실측)
    const vectorTop = (await db.query(`SELECT text FROM bench_all WHERE id < $2 ORDER BY embedding <=> $1::vector LIMIT 3`, [vec(q), N])).rows.map((r) => r.text.slice(0, 60));
    const keywordTop = rankByKeyword(question, chunks, 3).map((r) => r.chunk.text.slice(0, 60));
    console.log(`\n질문: ${question}\n  vector : ${vectorTop.join("\n           ")}\n  keyword: ${keywordTop.join("\n           ")}`);
  }
}

async function main(): Promise<void> {
  const texts = await readRecords(N + QUERIES);
  if (texts.length < N + QUERIES) throw new Error(`위성이 ${texts.length}개뿐이다 (필요: ${N + QUERIES}). BENCH_N을 줄인다`);
  console.log(`데이터: 위성 ${texts.length}개 (표 ${N} + 질문 ${QUERIES})\n예: ${texts[0]}`);
  await db.connect();
  await loadData(texts);
  const queries: Row[] = (await db.query("SELECT id, text, embedding::text AS e FROM bench_all WHERE id >= $1 ORDER BY id", [N])).rows.map((r) => ({ id: r.id, text: r.text, embedding: JSON.parse(r.e) }));
  for (const n of SIZES) await benchSize(n, queries);
  await tinyPlan(queries);
  await textVsKeyword();
  await db.end();
}

await main();
