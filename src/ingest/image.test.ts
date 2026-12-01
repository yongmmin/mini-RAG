// 이미지 입구의 모양만 확인한다. describe를 가짜로 바꿔 끼우므로 Ollama가 필요 없다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IndexError } from "../errors.ts";
import { chunkMarkdown } from "./chunk.ts";
import { imageDataUrl, imageMime, loadImages } from "./image.ts";

// 임시 폴더: 이미지 두 장(이름순이 아니게 만든다) + 마크다운 + 다른 파일
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mini-rag-image-"));
  writeFileSync(join(dir, "b.jpg"), Buffer.from([1, 2, 3]));
  writeFileSync(join(dir, "a.PNG"), Buffer.from("png"));
  writeFileSync(join(dir, "notes.md"), "# 메모");
  writeFileSync(join(dir, "c.gif"), "gif");
  return dir;
}

test("imageMime: png·jpg·jpeg만 이미지로 본다 (대소문자 무시)", () => {
  assert.equal(imageMime("a.png"), "image/png");
  assert.equal(imageMime("a.JPG"), "image/jpeg");
  assert.equal(imageMime("a.jpeg"), "image/jpeg");
  assert.equal(imageMime("a.md"), undefined);
  assert.equal(imageMime("a.gif"), undefined);
});

test("imageDataUrl: 파일 바이트를 base64 data URL로 바꾼다", () => {
  const dir = makeDir();
  assert.equal(imageDataUrl("b.jpg", dir), `data:image/jpeg;base64,${Buffer.from([1, 2, 3]).toString("base64")}`);
});

test("loadImages: 이미지만 이름순으로, 설명문을 '이미지: x > 이미지 설명' 문서로 만든다", async () => {
  const dir = makeDir();
  const seen: string[] = [];
  const docs = await loadImages(dir, async (dataUrl) => {
    seen.push(dataUrl);
    return `  설명 ${seen.length}  \n`;
  });
  assert.deepEqual(seen, [imageDataUrl("a.PNG", dir), imageDataUrl("b.jpg", dir)]); // md·gif는 모델에 보내지 않는다
  assert.deepEqual(docs, [
    { source: "a.PNG", text: "# 이미지: a.PNG\n\n## 이미지 설명\n\n설명 1" },
    { source: "b.jpg", text: "# 이미지: b.jpg\n\n## 이미지 설명\n\n설명 2" },
  ]);
  // 뒤 단계는 그대로: 같은 chunkMarkdown이 조각 하나로 자르고, source가 원본 이미지 위치가 된다
  assert.deepEqual(chunkMarkdown(docs[0].source, docs[0].text), [
    { id: "a.PNG#0", source: "a.PNG", heading: "이미지 설명", text: "이미지: a.PNG > 이미지 설명\n설명 1" },
  ]);
});

test("loadImages: 설명이 비면 IndexError (조용히 사라지지 않게)", async () => {
  const dir = makeDir();
  await assert.rejects(loadImages(dir, async () => "  "), IndexError);
});
