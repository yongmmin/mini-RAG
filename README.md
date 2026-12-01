# mini-RAG — learn RAG by building it, one step at a time

> **This is a study repository, not a product.**
> It builds a tiny Retrieval-Augmented Generation (RAG) pipeline from scratch, in small steps, so you can see exactly **how it works and what data moves between each part**.
> No frameworks and no cloud API. Everything runs on your laptop with [Ollama](https://ollama.com). The vector store is a JSON file until Phase 11, which adds Postgres + pgvector (in Docker) as an option.

Each step ("Phase") is its own pull request. The PR description explains what was built, how the data flows, what was learned, how to check it yourself, and the known limits. Read the PRs in order and you get a short course on RAG, backed by real code and real output.

## The pipeline you will build

```
Indexing (once, when the documents change)
  docs/*.md ──split──▶ 14 chunks ──bge-m3──▶ 1024 numbers per chunk ──▶ index.json (text + hash + vector), or a Postgres table with STORE=pgvector
  docs/*.png ──gemma3 (vision)──▶ a text description ──▶ the same path as the .md files (2 more chunks)
  (re-running ingest embeds only chunks whose text changed; the others reuse their vector from the previous index.json)

Answering (every question)
  question ──bge-m3──▶ 1024 numbers
     └─ compare with every chunk in index.json (cosine similarity), or let pgvector do it in SQL ──▶ top 3 chunks
          └─ [system rules] + [material: the 3 chunks] + [question] ──▶ gemma3 ──▶ answer with [n] citations
             (if a chunk came from an image, the original image is sent along too)
```

## Study path

Follow the phases in order. Each one starts with a concept, adds a small piece of code, and ends with something you can run and look at.

| Phase | Topic | What you learn | PR |
|---|---|---|---|
| 0 | Environment check | A local LLM is just an HTTP server; disk vs memory; chat model vs embedding model | [#1](https://github.com/yongmmin/mini-RAG/pull/1) |
| 1 | Source documents | Why "one section = one topic" matters; a deliberately missing topic; conflicting facts become wrong answers | [#2](https://github.com/yongmmin/mini-RAG/pull/2) |
| 2 | Chunking | Why not send the whole document; split by headings, not by character count; why each chunk gets a "Doc > Section" header | [#3](https://github.com/yongmmin/mini-RAG/pull/3) |
| 3 | Embedding + index | What "1024 dimensions" means; indexing happens ahead of time; why the index stores the text and the model name | [#4](https://github.com/yongmmin/mini-RAG/pull/4) |
| 4 | Retrieval | Cosine similarity by hand; real scores; search never says "nothing found" | [#5](https://github.com/yongmmin/mini-RAG/pull/5) |
| 5 | Generation | The exact messages the LLM receives; system vs user roles; a prompt example that leaked into answers | [#6](https://github.com/yongmmin/mini-RAG/pull/6) |
| 6 | Tuning experiments | Change one setting at a time; when retrieval is right but the answer is wrong; top-K trade-offs | [#7](https://github.com/yongmmin/mini-RAG/pull/7) |
| 7 | Evaluation | A fixed 18-question set; retrieval (hit@3) and refusals scored separately; a perfect score that still hides the chunk-level change seen in Phase 6 | [#9](https://github.com/yongmmin/mini-RAG/pull/9) |
| 8 | Hybrid search | Keyword search (BM25 over character bigrams) written by hand; merging two rankings by rank (RRF), not by score; a harder 25-question set where vector and keyword miss different questions | [#11](https://github.com/yongmmin/mini-RAG/pull/11) |
| 9 | Incremental indexing | Same text + same model = same vector, so only changed chunks are embedded again; compare chunks by content hash, not by position (ids shift when a section is inserted) | [#13](https://github.com/yongmmin/mini-RAG/pull/13) |
| 10 | Image input | The back end only knows text, so an image becomes a description written by a vision model; that description caps what retrieval can find, and an example list in the prompt was copied straight into it; sending the original image at answer time recovers missing details, but only for images that were found; prompts switched to English | [#14](https://github.com/yongmmin/mini-RAG/pull/14) |
| 11 | Vector database (pgvector) | Same pipeline, the store moves to Postgres and the search to SQL; exact search vs HNSW on 10,000 real embeddings (14–24x faster across seven runs at about 99.3% recall@10, worst query 60%); the planner skips the index on small tables; a text embedding does not know how big a number is | [#15](https://github.com/yongmmin/mini-RAG/pull/15) |

Each phase is one PR, so its diff shows only that phase. All of them are merged into `main`, and each phase's branch still exists: check one out (for example `git checkout feat/phase-4-search`) to see the repository as it was at that step.

The full original plan (in Korean) is in [PLAN.md](PLAN.md). The Phase 6–11 experiment results are in [NOTES.md](NOTES.md) (Korean). What to build next (scaling to many documents, images and video, and the next phases) is in [ROADMAP.md](ROADMAP.md) (Korean).

## Requirements

- Tested on macOS
- Node.js 24 (`.nvmrc` pins 24.22.1, use `nvm use`)
- [Ollama](https://ollama.com), running natively (on a Mac, Docker cannot use the Apple Silicon GPU and is very slow)
- Docker, only for Phase 11 (`STORE=pgvector` and the vector benchmark): `docker compose up -d` starts Postgres + pgvector on `127.0.0.1:5433`

```bash
brew install ollama      # or install the Ollama app, which starts the server for you
ollama serve             # only if you did not install the app
ollama pull gemma3:4b    # chat model: reads the material and writes the answer (also reads the images in docs/)
ollama pull bge-m3       # embedding model: turns text into 1024 numbers
```

## Run it

```bash
nvm use
npm install
npm run check                       # Node, Ollama server, models, chat call, embedding call
npm run ingest -- --dry-run         # show the chunks only
npm run ingest                      # embed changed chunks only and write index.json (--full: embed everything again)
npm run search "예약을 언제까지 취소할 수 있어?"   # top 3 chunks with scores
npm run search -- --mode hybrid "OBS-로 시작하는 번호는 뭐야?"   # --mode vector (default) | keyword | hybrid
npm run ask "예약을 언제까지 취소할 수 있어?"      # answer with [n] citations
npm run ask -- "강릉 지상국은 어떤 주파수 대역을 써?" --no-image   # answer from the image description only, without the original image
npm run eval   # score retrieval (hit@3) and refusals on eval/questions.json

# Phase 11: the same pipeline on Postgres + pgvector
docker compose up -d
STORE=pgvector npm run ingest       # writes only changed rows
STORE=pgvector npm run eval
BENCH_GP_FILE=/path/to/gp.csv npx tsx scripts/bench-vector.ts   # exact search vs HNSW on your own satellite GP CSV (not in this repo)
npm test
```

Models can be swapped with environment variables, for example `CHAT_MODEL=qwen3:8b npm run ask "..."`. If you change `EMBED_MODEL`, run `npm run ingest` again: vectors from different embedding models cannot be compared.

## A note on language

The sample documents and example questions are in **Korean**. The prompts (the instructions sent to the models) are in English; they ask for answers in the question's language, and the refusal phrase stays Korean. They describe a fictional satellite-observation booking service called "Haneulchang" (하늘창). The code, the method and the lessons do not depend on the language. To study with your own material, replace the files in `docs/` and re-run `npm run ingest`.

## Ground rules

These rules keep the moving parts visible:

- **No RAG frameworks** (no LangChain or LlamaIndex). Every step is written by hand.
- **A vector database only when it teaches something.** `index.json` is the default vector store, and its search loop is a few lines of TypeScript. Phase 11 adds Postgres + pgvector as an option (`STORE=pgvector`) to compare the same pipeline on a real vector database.
- **No external LLM API.** Everything runs on a local Ollama server.
- **Minimal dependencies:** `openai` (used only as a client for Ollama's OpenAI-compatible API), `pg` (Postgres client, Phase 11), `tsx`, `typescript`, `@types/node`, `@types/pg`.

## Repository layout

```
docs/               source documents and images (the knowledge the answers are based on)
eval/questions.json   fixed evaluation questions with the expected source section
scripts/check-env.ts  environment check
scripts/bench-vector.ts  Phase 11 benchmark: exact search vs HNSW (speed, recall@10); src/bench/gp.ts turns a GP record into text
docker-compose.yml  Postgres + pgvector for Phase 11
src/config.ts       every tunable in one place: paths, Ollama URL, model names, chunk size, top-K, BM25/RRF constants
src/types.ts        shared data shapes: document, chunk, index file, search result, search mode
src/errors.ts       IndexError / ChatError and Ollama error → "cause + fix command" messages
src/llm.ts          Ollama client, embed(), chat()
src/ingest/         load.ts (docs/*.md → documents), image.ts (docs/*.png|jpg → vision-model description → documents), chunk.ts (markdown → chunks), indexer.ts (chunks → content hash → embed only new chunks → index)
src/store/          index.ts (STORE → json or pgvector), json-store.ts (index.json), pg-store.ts (Postgres table, changed rows only, vector search in SQL)
src/retrieval/      vector.ts (cosine), keyword.ts (bigram + BM25), hybrid.ts (RRF), search.ts (mode → ranker table)
src/generation/     prompt.ts (rules + numbered chunks (+ original images) → messages), ask.ts (search → prompt → answer)
src/evaluation/     score.ts (hit / refusal checks), run.ts (run the question set → scores)
src/cli/            ingest.ts, search.ts, ask.ts, eval.ts: argument parsing, printing, exit codes (npm run …)
src/**/*.test.ts    tests (node:test), next to the module they test
NOTES.md            Phase 6–11 experiment log (Korean)
PLAN.md             the study plan (Korean)
ROADMAP.md          next steps: scaling, multimodal, next phases (Korean)
```
