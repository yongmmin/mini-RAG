import { test } from "node:test";
import assert from "node:assert/strict";
import { gpToText, parseCsvLine } from "./gp.ts";

test("parseCsvLine: 따옴표 안 쉼표와 \"\"를 한 칸으로 읽는다", () => {
  assert.deepEqual(parseCsvLine('a,"SAT 1,2 DEB",,"say ""hi"""'), ["a", "SAT 1,2 DEB", "", 'say "hi"']);
});

test("gpToText: 이름·종류(한국어)·궤도 숫자를 한 줄로, 빈 칸·NaN은 '-'", () => {
  const text = gpToText({
    OBJECT_NAME: "TEST SAT", NORAD_CAT_ID: "99999", OBJECT_ID: "2020-001A", OBJECT_TYPE: "DEBRIS", COUNTRY_CODE: "",
    LAUNCH_DATE: "2020-01-01", RCS_SIZE: "SMALL", PERIAPSIS: "123.456", APOAPSIS: "NaN", INCLINATION: "45.6789",
    ECCENTRICITY: "0.0123456", PERIOD: "99.876", EPOCH: "2020-02-03T04:05:06.000Z",
  });
  assert.equal(
    text,
    "TEST SAT (NORAD 99999, 2020-001A): 파편 · 국가 - · 발사 2020-01-01 · 크기 SMALL. 궤도: 근지점 123 km, 원지점 - km, 경사각 45.68°, 이심률 0.0123, 주기 99.9분. epoch 2020-02-03",
  );
});
