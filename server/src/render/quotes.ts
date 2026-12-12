/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板名言库与按日轮换。条目照 companion/ReadPicoKit/Sources/ReadPicoKit/Quotes.swift
 * 原样搬运（中文，不翻译）；轮换只看东八区的自然日，同一天恒定，跨天换条。
 *
 * English: The dashboard quote library and its daily rotation. Entries are carried over
 * verbatim from Quotes.swift; the rotation reads only the natural day in UTC+8, so repeated
 * renders on one day return the same line and the next day moves on.
 *
 * 冻结：不联网、不读文件、不用随机数；轮换只读日期，不读时刻。
 * Frozen: No networking, no file access, no randomness; the rotation reads the date only,
 * never the clock.
 */

/// 名言一条：正文 + 可选作者。/ One quote: text plus an optional author.
export interface Quote {
  text: string;
  author?: string;
}

// 一天的毫秒数；日序号按它换算。/ Milliseconds in a day, the unit of the day number.
const DAY_MS = 86_400_000;

/// 内置池，至少 30 条；条目顺序不影响轮换稳定性。
/// The built-in pool, 30 entries or more; its order does not change the rotation's stability.
export const QUOTES: readonly Quote[] = [
  { text: "学而时习之，不亦说乎。", author: "孔子" },
  { text: "温故而知新，可以为师矣。", author: "孔子" },
  { text: "三人行，必有我师焉。", author: "孔子" },
  { text: "知之为知之，不知为不知，是知也。", author: "孔子" },
  { text: "君子和而不同，小人同而不和。", author: "孔子" },
  { text: "见贤思齐焉，见不贤而内自省也。", author: "孔子" },
  { text: "己所不欲，勿施于人。", author: "孔子" },
  { text: "敏而好学，不耻下问。", author: "孔子" },
  { text: "学而不思则罔，思而不学则殆。", author: "孔子" },
  { text: "知者不惑，仁者不忧，勇者不惧。", author: "孔子" },
  { text: "岁寒，然后知松柏之后凋也。", author: "孔子" },
  { text: "君子坦荡荡，小人长戚戚。", author: "孔子" },
  { text: "不义而富且贵，于我如浮云。", author: "孔子" },
  { text: "工欲善其事，必先利其器。", author: "孔子" },
  { text: "朝闻道，夕死可矣。", author: "孔子" },
  { text: "上善若水，水善利万物而不争。", author: "老子" },
  { text: "千里之行，始于足下。", author: "老子" },
  { text: "知人者智，自知者明。", author: "老子" },
  { text: "胜人者有力，自胜者强。", author: "老子" },
  { text: "知足者富。", author: "老子" },
  { text: "祸兮福之所倚，福兮祸之所伏。", author: "老子" },
  { text: "天下难事，必作于易；天下大事，必作于细。", author: "老子" },
  { text: "合抱之木，生于毫末。", author: "老子" },
  { text: "少则得，多则惑。", author: "老子" },
  { text: "大直若屈，大巧若拙，大辩若讷。", author: "老子" },
  { text: "夫唯不争，故天下莫能与之争。", author: "老子" },
  { text: "天行健，君子以自强不息。", author: "《周易》" },
  { text: "地势坤，君子以厚德载物。", author: "《周易》" },
  { text: "满招损，谦受益。", author: "《尚书》" },
  { text: "凡事豫则立，不豫则废。", author: "《礼记》" },
  { text: "博学之，审问之，慎思之，明辨之，笃行之。", author: "《礼记》" },
  { text: "玉不琢，不成器；人不学，不知道。", author: "《礼记》" },
  { text: "身修而后家齐，家齐而后国治，国治而后天下平。", author: "《礼记》" },
  { text: "水至清则无鱼，人至察则无徒。", author: "《大戴礼记》" },
  { text: "老吾老，以及人之老；幼吾幼，以及人之幼。", author: "孟子" },
  { text: "富贵不能淫，贫贱不能移，威武不能屈。", author: "孟子" },
  { text: "天将降大任于是人也，必先苦其心志。", author: "孟子" },
  { text: "尽信书，则不如无书。", author: "孟子" },
  { text: "生于忧患，死于安乐。", author: "孟子" },
  { text: "得道者多助，失道者寡助。", author: "孟子" },
  { text: "民为贵，社稷次之，君为轻。", author: "孟子" },
  { text: "天时不如地利，地利不如人和。", author: "孟子" },
  { text: "吾生也有涯，而知也无涯。", author: "庄子" },
  { text: "君子之交淡若水，小人之交甘若醴。", author: "庄子" },
  { text: "相濡以沫，不如相忘于江湖。", author: "庄子" },
  { text: "天地有大美而不言。", author: "庄子" },
  { text: "井蛙不可以语于海者，拘于虚也。", author: "庄子" },
  { text: "不积跬步，无以至千里。", author: "荀子" },
  { text: "青，取之于蓝，而青于蓝。", author: "荀子" },
  { text: "锲而舍之，朽木不折；锲而不舍，金石可镂。", author: "荀子" },
  { text: "志不强者智不达。", author: "墨子" },
  { text: "路漫漫其修远兮，吾将上下而求索。", author: "屈原" },
  { text: "亦余心之所善兮，虽九死其犹未悔。", author: "屈原" },
  { text: "桃李不言，下自成蹊。", author: "司马迁《史记》" },
  { text: "人固有一死，或重于泰山，或轻于鸿毛。", author: "司马迁" },
  { text: "不飞则已，一飞冲天；不鸣则已，一鸣惊人。", author: "司马迁" },
  { text: "前事不忘，后事之师。", author: "《战国策》" },
  { text: "亡羊而补牢，未为迟也。", author: "《战国策》" },
  { text: "精诚所至，金石为开。", author: "《后汉书》" },
  { text: "静以修身，俭以养德。", author: "诸葛亮《诫子书》" },
  { text: "非淡泊无以明志，非宁静无以致远。", author: "诸葛亮" },
  { text: "勿以恶小而为之，勿以善小而不为。", author: "刘备" },
  { text: "读书破万卷，下笔如有神。", author: "杜甫" },
  { text: "会当凌绝顶，一览众山小。", author: "杜甫" },
  { text: "长风破浪会有时，直挂云帆济沧海。", author: "李白" },
  { text: "天生我材必有用，千金散尽还复来。", author: "李白" },
  { text: "欲穷千里目，更上一层楼。", author: "王之涣" },
  { text: "大漠孤烟直，长河落日圆。", author: "王维" },
  { text: "海内存知己，天涯若比邻。", author: "王勃" },
  { text: "穷且益坚，不坠青云之志。", author: "王勃" },
  { text: "业精于勤，荒于嬉；行成于思，毁于随。", author: "韩愈" },
  { text: "千里马常有，而伯乐不常有。", author: "韩愈" },
  { text: "不畏浮云遮望眼，只缘身在最高层。", author: "王安石" },
  { text: "先天下之忧而忧，后天下之乐而乐。", author: "范仲淹" },
  { text: "不以物喜，不以己悲。", author: "范仲淹" },
  { text: "忧劳可以兴国，逸豫可以亡身。", author: "欧阳修" },
  { text: "醉翁之意不在酒，在乎山水之间也。", author: "欧阳修" },
  { text: "为天地立心，为生民立命，为往圣继绝学，为万世开太平。", author: "张载" },
  { text: "问渠那得清如许，为有源头活水来。", author: "朱熹" },
  { text: "少年易老学难成，一寸光阴不可轻。", author: "朱熹" },
  { text: "纸上得来终觉浅，绝知此事要躬行。", author: "陆游" },
  { text: "山重水复疑无路，柳暗花明又一村。", author: "陆游" },
  { text: "天下兴亡，匹夫有责。", author: "顾炎武" },
  { text: "学贵有疑，小疑则小进，大疑则大进。", author: "陆九渊" },
  { text: "宠辱不惊，闲看庭前花开花落。", author: "洪应明《菜根谭》" },
  { text: "咬定青山不放松，立根原在破岩中。", author: "郑板桥" },
  { text: "千磨万击还坚劲，任尔东西南北风。", author: "郑板桥" },
  { text: "海纳百川，有容乃大；壁立千仞，无欲则刚。", author: "林则徐" },
  { text: "苟利国家生死以，岂因祸福避趋之。", author: "林则徐" },
  { text: "江山代有才人出，各领风骚数百年。", author: "赵翼" },
  { text: "落红不是无情物，化作春泥更护花。", author: "龚自珍" },
  { text: "我劝天公重抖擞，不拘一格降人才。", author: "龚自珍" },
];

// 按给定时区把毫秒归到当天，返回自 1970-01-01 起的日序号。
// Reduce milliseconds to the day in the given zone and return its day number since 1970-01-01.
function dayNumber(now: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const fields: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(now))) {
    if (part.type === "literal") continue;
    fields[part.type] = Number(part.value);
  }
  // 当地日期的零点按同一数值刻度表示，除以一天就是日序号。
  // The local date's midnight on the same numeric scale; dividing by a day gives the day number.
  const midnight = Date.UTC(fields.year ?? 1970, (fields.month ?? 1) - 1, fields.day ?? 1);
  return Math.floor(midnight / DAY_MS);
}

/// 按「东八区当天的序号」取一条，同一自然日恒定。
/// One quote per natural day in UTC+8, stable within that natural day.
export function quoteOfDay(now: number, timezone: string): Quote {
  // 空池是编程错误，不静默返回空串。/ An empty pool is a programming error, never a silent blank.
  if (QUOTES.length === 0) {
    throw new Error("名言池为空 / the quote pool is empty");
  }
  const index = dayNumber(now, timezone) % QUOTES.length;
  return QUOTES[index < 0 ? index + QUOTES.length : index]!;
}
