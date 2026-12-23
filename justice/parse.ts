// !심판 / !석방 인자 파싱과 처벌 기간 계산 (디스코드 의존 없는 순수 함수만 둔다 — 테스트용)

export const DEFAULT_REASON = "없";

// 디스코드 타임아웃 최대 기간
export const MAX_TIMEOUT_SEC = 28 * 86400;

const MINUTE = 60;
const WEEK = 7 * 86400;

// 앞에서부터 접두어로 비교한다 (원본 JEE6 parse_time_string과 같은 규칙: "10min"→분, "2시간"→시간)
const TIME_UNITS: [string, number][] = [
  ["초", 1],
  ["s", 1],
  ["sec", 1],
  ["분", 60],
  ["m", 60],
  ["min", 60],
  ["시간", 3600],
  ["h", 3600],
  ["hr", 3600],
  ["일", 86400],
  ["d", 86400],
  ["day", 86400],
];

// "30초", "10m", "2 시간", "1d" → 초. 알아볼 수 없으면 null.
export function parseDuration(input: string): number | null {
  const match = input.trim().match(/^(\d+)\s*([a-zA-Z가-힣]+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  for (const [prefix, sec] of TIME_UNITS) {
    if (unit.startsWith(prefix)) return value * sec;
  }
  return null;
}

// 전과 1~3회는 1분, 4회부터는 1주일 (원본 그대로)
export function escalatedDuration(count: number): number {
  return count <= 3 ? MINUTE : WEEK;
}

export function formatDuration(sec: number): string {
  if (sec === MINUTE) return "60초";
  if (sec === WEEK) return "1주일";
  if (sec % 86400 === 0) return `${sec / 86400}일`;
  if (sec % 3600 === 0) return `${sec / 3600}시간`;
  if (sec % 60 === 0) return `${sec / 60}분`;
  return `${sec}초`;
}

export interface JudgeArgs {
  reason: string;
  period: string | null;
}

// "-m 사유 여러 단어 -p 10분" 형태. -m은 다음 "-"로 시작하는 토큰 전까지를 사유로 본다.
export function parseJudgeArgs(tokens: string[]): JudgeArgs {
  let reason = DEFAULT_REASON;
  let period: string | null = null;

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if ((t === "-m" || t === "--message") && i + 1 < tokens.length) {
      let j = i + 1;
      const parts: string[] = [];
      while (j < tokens.length && !tokens[j].startsWith("-")) parts.push(tokens[j++]);
      if (parts.length > 0) reason = parts.join(" ");
      i = j;
    } else if ((t === "-p" || t === "--period") && i + 1 < tokens.length) {
      period = tokens[i + 1];
      i += 2;
    } else {
      i++;
    }
  }
  return { reason, period };
}

export type DurationResult = { sec: number } | { error: string };

// -p 값 검증. 원본은 형식이 틀리면 조용히 1분으로 처리했는데, 이제는 오류로 알려준다.
export function resolvePeriod(period: string): DurationResult {
  const sec = parseDuration(period);
  if (sec === null)
    return { error: "기간 형식이 올바르지 않아요. (예: `30초`, `10분`, `2시간`, `1일`)" };
  if (sec <= 0) return { error: "기간은 1초 이상이어야 해요." };
  if (sec > MAX_TIMEOUT_SEC) return { error: "타임아웃은 최대 28일까지만 걸 수 있어요." };
  return { sec };
}

// discord.py의 bool 변환과 같은 값들을 참으로 본다
const TRUTHY = new Set(["true", "yes", "y", "1", "on", "enable", "enabled"]);

export function parseBool(token: string | undefined): boolean {
  return token !== undefined && TRUTHY.has(token.toLowerCase());
}

// "<@123>", "<@!123>", "123" → 유저 ID
export function parseUserId(token: string | undefined): string | null {
  if (!token) return null;
  const match = token.match(/^<@!?(\d{17,20})>$/) ?? token.match(/^(\d{17,20})$/);
  return match ? match[1] : null;
}
