import test from "node:test";
import assert from "node:assert/strict";
import {
  parseDuration,
  escalatedDuration,
  formatDuration,
  parseJudgeArgs,
  resolvePeriod,
  parseBool,
  parseUserId,
  MAX_TIMEOUT_SEC,
} from "./parse.js";

test("기간 단위 파싱 (한글/영문)", () => {
  assert.equal(parseDuration("30초"), 30);
  assert.equal(parseDuration("10분"), 600);
  assert.equal(parseDuration("10m"), 600);
  assert.equal(parseDuration("10min"), 600);
  assert.equal(parseDuration("2시간"), 7200);
  assert.equal(parseDuration("3h"), 10800);
  assert.equal(parseDuration("1일"), 86400);
  assert.equal(parseDuration("1d"), 86400);
  assert.equal(parseDuration("5sec"), 5);
});

test("알아볼 수 없는 기간은 null", () => {
  assert.equal(parseDuration("10"), null);
  assert.equal(parseDuration("분"), null);
  assert.equal(parseDuration("10x"), null);
  assert.equal(parseDuration("abc"), null);
});

test("-p 검증: 형식 오류, 0, 28일 초과는 오류", () => {
  assert.ok("error" in resolvePeriod("이상한값"));
  assert.ok("error" in resolvePeriod("0분"));
  assert.ok("error" in resolvePeriod("29일"));
  assert.deepEqual(resolvePeriod("28일"), { sec: MAX_TIMEOUT_SEC });
});

test("전과 누적 처벌 기간: 1~3회 1분, 4회부터 1주일", () => {
  assert.equal(escalatedDuration(1), 60);
  assert.equal(escalatedDuration(3), 60);
  assert.equal(escalatedDuration(4), 7 * 86400);
  assert.equal(escalatedDuration(10), 7 * 86400);
});

test("기간 표시", () => {
  assert.equal(formatDuration(60), "1분");
  assert.equal(formatDuration(7 * 86400), "1주일");
  assert.equal(formatDuration(30), "30초");
  assert.equal(formatDuration(600), "10분");
  assert.equal(formatDuration(7200), "2시간");
  assert.equal(formatDuration(86400 * 3), "3일");
});

test("-m 사유는 다음 옵션 전까지, -p는 다음 토큰", () => {
  assert.deepEqual(parseJudgeArgs(["-m", "도배", "그만", "-p", "10분"]), {
    reason: "도배 그만",
    period: "10분",
  });
  assert.deepEqual(parseJudgeArgs(["-p", "1h", "--message", "욕설"]), {
    reason: "욕설",
    period: "1h",
  });
  assert.deepEqual(parseJudgeArgs([]), { reason: "그냥", period: null });
});

test("석방 전과삭제 플래그", () => {
  assert.equal(parseBool("true"), true);
  assert.equal(parseBool("TRUE"), true);
  assert.equal(parseBool("1"), true);
  assert.equal(parseBool("false"), false);
  assert.equal(parseBool(undefined), false);
});

test("멘션/ID에서 유저 ID 추출", () => {
  assert.equal(parseUserId("<@123456789012345678>"), "123456789012345678");
  assert.equal(parseUserId("<@!123456789012345678>"), "123456789012345678");
  assert.equal(parseUserId("123456789012345678"), "123456789012345678");
  assert.equal(parseUserId("<@&123456789012345678>"), null);
  assert.equal(parseUserId("홍길동"), null);
  assert.equal(parseUserId(undefined), null);
});
