import {
  ChatInputCommandInteraction,
  DiscordAPIError,
  EmbedBuilder,
  Guild,
  GuildMember,
  Message,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import { Ctx, ctxFromInteraction, ctxFromMessage, handleAdminToggle } from "../ctx.js";
import {
  getJusticeCount,
  recordJudgement,
  decrementJusticeCount,
  getJusticeEnabled,
  setJusticeEnabled,
} from "../db.js";
import {
  DEFAULT_REASON,
  escalatedDuration,
  formatDuration,
  parseBool,
  parseJudgeArgs,
  parseUserId,
  resolvePeriod,
} from "./parse.js";

// 원본 JEE6 별칭 그대로. 비교는 소문자로 하므로 J/JUDGE, R/RELEASE도 같이 걸린다.
const JUDGE_ALIASES = new Set(["심판", "judge", "j", "타임아웃", "ㅓ"]);
const RELEASE_ALIASES = new Set(["석방", "release", "r", "ㄱ"]);

const COLOR_BLUE = 0x3498db;
const COLOR_GREEN = 0x2ecc71;
const COLOR_RED = 0xe74c3c;

// 감사 로그 사유는 512자, DB 컬럼은 1000자 제한
const AUDIT_REASON_MAX = 512;
const REASON_MAX = 1000;

const JUDGE_USAGE = "사용법: `!심판 @유저 (-m 사유) (-p 기간)`";
const RELEASE_USAGE = "사용법: `!석방 @유저 (true: 전과 -1)`";
const PERMISSION_ERROR = "봇에게 타임아웃 권한이 없거나, 봇 역할이 대상보다 낮아요.";

function errorEmbed(message: string): EmbedBuilder {
  return new EmbedBuilder().setColor(COLOR_RED).setTitle("❗ 오류").setDescription(message);
}

function replyError(ctx: Ctx, message: string): Promise<unknown> {
  return ctx.reply({ embeds: [errorEmbed(message)], allowedMentions: { parse: [] } });
}

function isMissingPermissions(err: unknown): boolean {
  return err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.MissingPermissions;
}

// 원본은 대상 검사가 없어서 자기 자신·관리자·윗역할에게도 명령이 나갔다가 API 에러로 끝났다
function checkTarget(guild: Guild, moderator: GuildMember, target: GuildMember): string | null {
  if (target.id === moderator.id) return "자기 자신은 심판할 수 없어요.";
  if (target.id === guild.members.me?.id) return "저는 심판할 수 없어요.";
  if (target.id === guild.ownerId) return "서버 주인은 심판할 수 없어요.";
  if (target.permissions.has(PermissionFlagsBits.Administrator))
    return "관리자 권한이 있는 유저는 타임아웃할 수 없어요.";
  if (
    moderator.id !== guild.ownerId &&
    moderator.roles.highest.comparePositionTo(target.roles.highest) <= 0
  )
    return "나보다 역할이 높거나 같은 유저는 심판할 수 없어요.";
  if (!target.moderatable) return "봇 역할이 대상보다 낮거나 봇에게 타임아웃 권한이 없어요.";
  return null;
}

interface Prepared {
  guild: Guild;
  moderator: GuildMember;
  target: GuildMember;
}

// 공통 전처리: 서버/권한/대상 확인. 문제가 있으면 직접 답하고 null.
async function prepare(
  ctx: Ctx,
  canModerate: boolean,
  target: GuildMember | null,
  usage: string,
): Promise<Prepared | null> {
  const guild = ctx.guild;
  if (!guild) {
    await ctx.replyPrivate("❌ 이 명령어는 서버에서만 사용할 수 있습니다.");
    return null;
  }
  if (!canModerate) {
    await ctx.replyPrivate("❌ 멤버 타임아웃 권한이 필요합니다.");
    return null;
  }
  if (!target) {
    await replyError(ctx, `대상 유저를 찾을 수 없어요.\n${usage}`);
    return null;
  }
  const moderator = ctx.member ?? (await guild.members.fetch(ctx.authorId).catch(() => null));
  if (!moderator) {
    await replyError(ctx, "명령한 유저 정보를 불러오지 못했어요.");
    return null;
  }
  const problem = checkTarget(guild, moderator, target);
  if (problem) {
    await replyError(ctx, problem);
    return null;
  }
  return { guild, moderator, target };
}

async function executeJudge(
  ctx: Ctx,
  canModerate: boolean,
  targetMember: GuildMember | null,
  reasonInput: string | null,
  period: string | null,
): Promise<void> {
  // 꺼져 있어도 !석방은 막지 않는다 — 끄기 전에 걸린 타임아웃은 풀 수 있어야 하므로
  if (ctx.guildId && !(await getJusticeEnabled(ctx.guildId))) {
    await ctx.replyPrivate("🔒 현재 서버에서 심판 기능이 비활성화되어 있습니다.");
    return;
  }
  const p = await prepare(ctx, canModerate, targetMember, JUDGE_USAGE);
  if (!p) return;
  const { guild, moderator, target } = p;
  const reason = (reasonInput?.trim() || DEFAULT_REASON).slice(0, REASON_MAX);

  await ctx.defer();

  const prevCount = await getJusticeCount(guild.id, target.id);
  let durationSec: number;
  if (period) {
    const resolved = resolvePeriod(period);
    if ("error" in resolved) {
      await replyError(ctx, resolved.error);
      return;
    }
    durationSec = resolved.sec;
  } else {
    durationSec = escalatedDuration(prevCount + 1);
  }

  // 원본은 전과를 먼저 올리고 타임아웃을 걸어서, 타임아웃이 실패해도 전과가 남았다. 이제는 성공한 뒤에만 기록한다.
  try {
    await target.timeout(durationSec * 1000, reason.slice(0, AUDIT_REASON_MAX));
  } catch (err) {
    if (isMissingPermissions(err)) {
      await replyError(ctx, PERMISSION_ERROR);
      return;
    }
    throw err;
  }

  let count: number;
  try {
    count = await recordJudgement(guild.id, target.id, moderator.id, reason, durationSec);
  } catch (err) {
    // 타임아웃은 이미 걸렸으니 처벌 결과는 그대로 알리고, 기록 실패만 로그로 남긴다
    console.error("[Justice] 기록 실패:", (err as Error).message);
    count = prevCount + 1;
  }

  const durationText = formatDuration(durationSec);
  await ctx.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR_BLUE)
        .setTitle("⚖️ 처벌")
        .setDescription(`전과 ${count}범 ${target}을(를) ${durationText} 동안 구금했습니다.`)
        .addFields({ name: "사유", value: reason, inline: true })
        .setFooter({ text: `by ${moderator.displayName}` }),
    ],
    allowedMentions: { parse: [] },
  });

  const dm = new EmbedBuilder()
    .setColor(COLOR_BLUE)
    .setTitle("✉️ 통지서")
    .setDescription(`당신은 **${guild.name}** 서버에서 ${durationText} 동안 타임아웃되었습니다.`)
    .addFields({ name: "사유", value: reason, inline: true })
    .setFooter({ text: `전과 ${count}회` });
  try {
    await target.send({ embeds: [dm] });
  } catch {
    // DM을 막아 둔 유저가 흔하다 — 처벌 자체는 성공이므로 알림만 남긴다
    await ctx.reply({
      content: `${target}님은 DM이 막혀 있어서 통지서를 보내지 못했어요.`,
      allowedMentions: { parse: [] },
    });
  }
}

async function executeRelease(
  ctx: Ctx,
  canModerate: boolean,
  targetMember: GuildMember | null,
  clearRecord: boolean,
): Promise<void> {
  const p = await prepare(ctx, canModerate, targetMember, RELEASE_USAGE);
  if (!p) return;
  const { guild, moderator, target } = p;

  // 원본은 timed_out_until이 비어 있는지만 봐서, 이미 만료된 타임아웃도 "구금 중"으로 판단했다
  if (!target.isCommunicationDisabled()) {
    await ctx.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR_BLUE)
          .setTitle("ℹ️ 알림")
          .setDescription(`${target}은(는) 타임아웃 상태가 아닙니다.`),
      ],
      allowedMentions: { parse: [] },
    });
    return;
  }

  await ctx.defer();
  try {
    await target.timeout(null);
  } catch (err) {
    if (isMissingPermissions(err)) {
      await replyError(ctx, PERMISSION_ERROR);
      return;
    }
    throw err;
  }

  const count = clearRecord
    ? await decrementJusticeCount(guild.id, target.id)
    : await getJusticeCount(guild.id, target.id);

  await ctx.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR_GREEN)
        .setTitle("🕊️ 석방")
        .setDescription(
          `전과 ${count}범 ${target}을(를) 석방했습니다.\n${clearRecord ? "(전과 -1)" : "(전과 유지)"}`,
        )
        .setFooter({ text: `by ${moderator.displayName}` }),
    ],
    allowedMentions: { parse: [] },
  });
}

async function resolveMember(guild: Guild, token: string | undefined): Promise<GuildMember | null> {
  const id = parseUserId(token);
  if (!id) return null;
  return guild.members.fetch(id).catch(() => null);
}

// !심판 on|off (관리자) / !심판 만 입력하면 현재 상태와 사용법
async function handleJusticeSetting(ctx: Ctx, setting: string | null): Promise<void> {
  if (setting === "on" || setting === "off") {
    await handleAdminToggle(ctx, setting === "on", "심판", setJusticeEnabled);
    return;
  }
  if (!ctx.guildId) {
    await ctx.replyPrivate("❌ 이 명령어는 서버에서만 사용할 수 있습니다.");
    return;
  }
  const enabled = await getJusticeEnabled(ctx.guildId);
  await ctx.reply(
    `⚖️ 현재 심판 기능: ${enabled ? "**활성화** ✅" : "**비활성화** 🔒"}\n${JUDGE_USAGE}\n켜기/끄기 (관리자): \`!심판 on\` / \`!심판 off\``,
  );
}

export async function handleJustice(message: Message): Promise<boolean> {
  const tokens = message.content.trim().split(/\s+/);
  const name = tokens[0].slice(1).toLowerCase();
  const isJudge = JUDGE_ALIASES.has(name);
  if (!isJudge && !RELEASE_ALIASES.has(name)) return false;

  const ctx = ctxFromMessage(message);
  const canModerate = message.member?.permissions.has(PermissionFlagsBits.ModerateMembers) ?? false;

  try {
    const sub = tokens[1]?.toLowerCase();
    if (isJudge && (sub === undefined || sub === "on" || sub === "off")) {
      await handleJusticeSetting(ctx, sub ?? null);
      return true;
    }

    const target = message.guild ? await resolveMember(message.guild, tokens[1]) : null;
    if (isJudge) {
      const { reason, period } = parseJudgeArgs(tokens.slice(2));
      await executeJudge(ctx, canModerate, target, reason, period);
    } else {
      await executeRelease(ctx, canModerate, target, parseBool(tokens[2]));
    }
  } catch (err) {
    console.error("[Justice]", err);
    await replyError(ctx, "처리 중 오류가 발생했어요.").catch(() => {});
  }
  return true;
}

export async function handleJusticeSlash(interaction: ChatInputCommandInteraction): Promise<void> {
  const ctx = ctxFromInteraction(interaction);
  const canModerate =
    interaction.memberPermissions?.has(PermissionFlagsBits.ModerateMembers) ?? false;
  const isJudge = interaction.commandName === "심판";
  const setting = isJudge ? interaction.options.getString("설정") : null;
  const user = interaction.options.getUser("대상");

  // /심판 설정:on|off, 또는 대상 없이 /심판 → 상태 확인
  if (isJudge && (setting || !user)) {
    await handleJusticeSetting(ctx, setting);
    return;
  }

  const target =
    interaction.guild && user
      ? await interaction.guild.members.fetch(user.id).catch(() => null)
      : null;

  if (isJudge) {
    await executeJudge(
      ctx,
      canModerate,
      target,
      interaction.options.getString("사유"),
      interaction.options.getString("기간"),
    );
  } else {
    await executeRelease(
      ctx,
      canModerate,
      target,
      interaction.options.getBoolean("전과삭제") ?? false,
    );
  }
}
