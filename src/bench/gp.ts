// 벤치마크 데이터 (Phase 11): 위성 GP(궤도 요소, Space-Track OMM 형식) CSV 한 줄 → embedding할 한국어 글 한 줄.
// 순수 함수만 둔다 (파일 읽기·DB는 scripts/bench-vector.ts). GP 데이터 파일은 레포에 넣지 않는다 (재배포 제한).

// CSV 한 줄 → 칸 배열. 따옴표 안의 쉼표(이름에 쉼표가 든 물체)와 "" (따옴표 자체)를 처리한다.
export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else cell += ch;
  }
  cells.push(cell);
  return cells;
}

const TYPE_KO: Record<string, string> = { PAYLOAD: "탑재체(위성)", "ROCKET BODY": "로켓 동체", DEBRIS: "파편", UNKNOWN: "미상" };

// 빈 칸·NaN은 "-"로. 숫자는 사람이 읽는 자리수로 줄인다 (embedding 모델에게 0.0123456과 0.0123은 그냥 다른 글자다).
const show = (value: string | undefined, digits?: number): string => {
  if (!value || value === "NaN") return "-";
  return digits === undefined || Number.isNaN(Number(value)) ? value : Number(value).toFixed(digits);
};

// GP 레코드 하나 → 글. 이름·종류 같은 글 정보와 궤도 숫자를 함께 넣는다. 근지점·원지점(PERIAPSIS·APOAPSIS)은 이미 고도(km)다.
export function gpToText(r: Record<string, string>): string {
  return (
    `${show(r.OBJECT_NAME)} (NORAD ${show(r.NORAD_CAT_ID)}, ${show(r.OBJECT_ID)}): ` +
    `${TYPE_KO[r.OBJECT_TYPE] ?? show(r.OBJECT_TYPE)} · 국가 ${show(r.COUNTRY_CODE)} · 발사 ${show(r.LAUNCH_DATE)} · 크기 ${show(r.RCS_SIZE)}. ` +
    `궤도: 근지점 ${show(r.PERIAPSIS, 0)} km, 원지점 ${show(r.APOAPSIS, 0)} km, 경사각 ${show(r.INCLINATION, 2)}°, ` +
    `이심률 ${show(r.ECCENTRICITY, 4)}, 주기 ${show(r.PERIOD, 1)}분. epoch ${show(r.EPOCH).slice(0, 10)}`
  );
}
