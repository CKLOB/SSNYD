import { EmbedBuilder, Message, ChatInputCommandInteraction } from "discord.js";
import { kstNow, fetchWithRetry, fetchNeis, getFallbackSchedule } from "../utils.js";
import { Ctx, ctxFromMessage, ctxFromInteraction } from "../ctx.js";
import { TtlCache } from "../cache.js";

interface ScheduleRow {
  AA_YMD: string;
  EVENT_NM: string;
}

// 학사일정은 월 단위 조회라 재요청이 많고, 등록된 일정은 당일 바뀌는 일이 거의 없어 TTL을 길게 둔다.
const CACHE_TTL = 3 * 60 * 60 * 1000;
const academicCache = new TtlCache<ScheduleRow[]>(24);

async function fetchAcademicSchedule(year: number, month: number): Promise<ScheduleRow[]> {
  const mm = String(month).padStart(2, "0");
  const lastDay = new Date(year, month, 0).getDate();
  const json = await fetchNeis("SchoolSchedule", {
    AA_FROM_YMD: `${year}${mm}01`,
    AA_TO_YMD: `${year}${mm}${String(lastDay).padStart(2, "0")}`,
  });
  if (json.RESULT) {
    if (json.RESULT.CODE === "INFO-200") return [];
    throw new Error(`${json.RESULT.CODE}: ${json.RESULT.MESSAGE}`);
  }
  return json.SchoolSchedule?.[1]?.row ?? [];
}

// 지나간 달(1~2월)을 물으면 올해가 아니라 다음 해 일정을 보여준다.
function resolveYear(nowYear: number, nowMonth: number, month: number): number {
  return month < nowMonth && month <= 2 ? nowYear + 1 : nowYear;
}

async function executeAcademic(ctx: Ctx, year: number, month: number): Promise<void> {
  try {
    const cacheKey = `${year}-${month}`;
    const cached = academicCache.get(cacheKey);
    let rows = cached ?? [];
    let isFallback = false;
    if (cached === undefined) {
      await ctx.defer();
      try {
        rows = await academicCache.getOrLoad(
          cacheKey,
          () => fetchWithRetry(() => fetchAcademicSchedule(year, month)),
          () => CACHE_TTL,
        );
      } catch (err) {
        console.warn(
          `[NEIS] 학사일정 API 호출 실패, fallback 데이터 사용을 시도합니다: ${(err as Error).message}`,
        );
      }
    }
    if (rows.length === 0) {
      const fbRows = getFallbackSchedule(year, month);
      if (fbRows.length > 0) {
        const mm = String(month).padStart(2, "0");
        rows = fbRows.map((r) => ({
          AA_YMD: `${year}${mm}${String(r.day).padStart(2, "0")}`,
          EVENT_NM: r.event,
        }));
        isFallback = true;
      }
    }

    if (rows.length === 0) {
      const embed = new EmbedBuilder()
        .setColor(0x6b7280)
        .setTitle(`📅 ${year}년 ${month}월 학사일정`)
        .setDescription("이번 달 등록된 학사일정이 없어!")
        .setFooter({ text: "NEIS 학사일정" });
      await ctx.reply({ embeds: [embed] });
      return;
    }

    const byDay = new Map<number, Set<string>>();
    for (const row of rows) {
      const day = parseInt(row.AA_YMD.slice(6, 8), 10);
      if (!byDay.has(day)) byDay.set(day, new Set());
      byDay.get(day)!.add(row.EVENT_NM);
    }

    const lines = [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([day, events]) => `**${day}일** ㅡ ${[...events].join(", ")}`);

    const embed = new EmbedBuilder()
      .setColor(0x3b82f6)
      .setTitle(`📅 ${year}년 ${month}월 학사일정`)
      .setDescription(lines.join("\n"))
      .setFooter({
        text: isFallback ? "NEIS 학사일정 · ⚠️ 수동 등록된 임시 정보" : "NEIS 학사일정",
      })
      .setTimestamp();

    await ctx.reply({ embeds: [embed] });
  } catch (err) {
    const embed = new EmbedBuilder()
      .setColor(0xef4444)
      .setTitle("❌ 오류 발생")
      .setDescription("학사일정을 불러오는 중 오류가 발생했어!")
      .setFooter({ text: (err as Error).message });
    await ctx.reply({ embeds: [embed] });
  }
}

export async function handleAcademic(message: Message): Promise<boolean> {
  const content = message.content.trim();
  if (!content.startsWith("!학사일정")) return false;

  const now = kstNow();
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth() + 1;

  const rest = content.slice("!학사일정".length).trim();
  if (rest) {
    const match = rest.match(/^(\d{1,2})월?$/);
    if (!match) {
      await message.reply("올바른 형식으로 입력해줘! (예: `!학사일정` 또는 `!학사일정 4월`)");
      return true;
    }
    month = parseInt(match[1], 10);
    if (month < 1 || month > 12) {
      await message.reply("1~12 사이의 달을 입력해줘!");
      return true;
    }
    year = resolveYear(year, now.getUTCMonth() + 1, month);
  }

  await executeAcademic(ctxFromMessage(message), year, month);
  return true;
}

export async function handleAcademicSlash(interaction: ChatInputCommandInteraction): Promise<void> {
  const now = kstNow();
  const nowMonth = now.getUTCMonth() + 1;
  const month = interaction.options.getInteger("월") ?? nowMonth;
  const year = resolveYear(now.getUTCFullYear(), nowMonth, month);
  await executeAcademic(ctxFromInteraction(interaction), year, month);
}
