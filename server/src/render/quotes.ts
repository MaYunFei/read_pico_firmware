/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板名言库与按日轮换。服务器名言池已独立扩充，不再与 companion 那份同步；
 * 轮换只看东八区的自然日，同一天恒定，跨天换条。
 *
 * English: The dashboard quote library and its daily rotation. The server quote pool has been
 * expanded independently and is no longer kept in sync with the companion copy; the rotation
 * reads only the natural day in UTC+8, so repeated renders on one day return the same line and
 * the next day moves on.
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
  // 古文励志 / Classical inspirational
  { text: "学而时习之，不亦说乎。", author: "孔子" },
  { text: "温故而知新，可以为师矣。", author: "孔子" },
  { text: "三人行，必有我师焉。", author: "孔子" },
  { text: "见贤思齐焉，见不贤而内自省也。", author: "孔子" },
  { text: "敏而好学，不耻下问。", author: "孔子" },
  { text: "学而不思则罔，思而不学则殆。", author: "孔子" },
  { text: "知者不惑，仁者不忧，勇者不惧。", author: "孔子" },
  { text: "岁寒，然后知松柏之后凋也。", author: "孔子" },
  { text: "士不可以不弘毅，任重而道远。", author: "曾子" },
  { text: "上善若水，水善利万物而不争。", author: "老子" },
  { text: "千里之行，始于足下。", author: "老子" },
  { text: "知人者智，自知者明。", author: "老子" },
  { text: "胜人者有力，自胜者强。", author: "老子" },
  { text: "天下难事，必作于易；天下大事，必作于细。", author: "老子" },
  { text: "合抱之木，生于毫末。", author: "老子" },
  { text: "天行健，君子以自强不息。", author: "《周易》" },
  { text: "地势坤，君子以厚德载物。", author: "《周易》" },
  { text: "凡事豫则立，不豫则废。", author: "《礼记》" },
  { text: "博学之，审问之，慎思之，明辨之，笃行之。", author: "《礼记》" },
  { text: "玉不琢，不成器；人不学，不知道。", author: "《礼记》" },
  { text: "富贵不能淫，贫贱不能移，威武不能屈。", author: "孟子" },
  { text: "天将降大任于是人也，必先苦其心志。", author: "孟子" },
  { text: "生于忧患，死于安乐。", author: "孟子" },
  { text: "不积跬步，无以至千里。", author: "荀子" },
  { text: "青，取之于蓝，而青于蓝。", author: "荀子" },
  { text: "锲而舍之，朽木不折；锲而不舍，金石可镂。", author: "荀子" },
  { text: "骐骥一跃，不能十步；驽马十驾，功在不舍。", author: "荀子" },
  { text: "志不强者智不达。", author: "墨子" },
  { text: "路漫漫其修远兮，吾将上下而求索。", author: "屈原" },
  { text: "亦余心之所善兮，虽九死其犹未悔。", author: "屈原" },
  { text: "不飞则已，一飞冲天；不鸣则已，一鸣惊人。", author: "司马迁" },
  { text: "精诚所至，金石为开。", author: "《后汉书》" },
  { text: "静以修身，俭以养德。", author: "诸葛亮《诫子书》" },
  { text: "非淡泊无以明志，非宁静无以致远。", author: "诸葛亮" },
  { text: "读书破万卷，下笔如有神。", author: "杜甫" },
  { text: "会当凌绝顶，一览众山小。", author: "杜甫" },
  { text: "长风破浪会有时，直挂云帆济沧海。", author: "李白" },
  { text: "天生我材必有用，千金散尽还复来。", author: "李白" },
  { text: "欲穷千里目，更上一层楼。", author: "王之涣" },
  { text: "穷且益坚，不坠青云之志。", author: "王勃" },
  { text: "业精于勤，荒于嬉；行成于思，毁于随。", author: "韩愈" },
  { text: "不畏浮云遮望眼，只缘身在最高层。", author: "王安石" },
  { text: "先天下之忧而忧，后天下之乐而乐。", author: "范仲淹" },
  { text: "少年易老学难成，一寸光阴不可轻。", author: "朱熹" },
  { text: "问渠那得清如许，为有源头活水来。", author: "朱熹" },
  { text: "纸上得来终觉浅，绝知此事要躬行。", author: "陆游" },
  { text: "山重水复疑无路，柳暗花明又一村。", author: "陆游" },
  { text: "为天地立心，为生民立命，为往圣继绝学，为万世开太平。", author: "张载" },
  { text: "咬定青山不放松，立根原在破岩中。", author: "郑板桥" },
  { text: "苟利国家生死以，岂因祸福避趋之。", author: "林则徐" },
  // 现代中文 / Modern Chinese
  { text: "其实地上本没有路，走的人多了，也便成了路。", author: "鲁迅" },
  { text: "愿中国青年都摆脱冷气，只是向上走。", author: "鲁迅" },
  { text: "不满是向上的车轮。", author: "鲁迅" },
  { text: "哪里有天才，我是把别人喝咖啡的工夫都用在工作上了。", author: "鲁迅" },
  { text: "成功的花，人们只惊羡她现时的明艳！", author: "冰心" },
  { text: "有了爱就有了一切。", author: "冰心" },
  { text: "读书好，好读书，读好书。", author: "冰心" },
  { text: "奋斗就是生活，人生只有前进。", author: "巴金" },
  { text: "讲真话，把心交给读者。", author: "巴金" },
  { text: "理想不抛弃苦心追求的人。", author: "巴金" },
  { text: "才华是刀刃，辛苦是磨刀石。", author: "老舍" },
  { text: "骄傲自满是我们的一座可怕的陷阱。", author: "老舍" },
  { text: "我的事业在中国，我的成就在中国，我的归宿在中国。", author: "钱学森" },
  { text: "不要失去信心，只要坚持不懈，就终会有成果的。", author: "钱学森" },
  { text: "聪明在于勤奋，天才在于积累。", author: "华罗庚" },
  { text: "勤能补拙是良训，一分辛苦一分才。", author: "华罗庚" },
  { text: "读书要从薄到厚，再从厚到薄。", author: "华罗庚" },
  { text: "人就像种子，要做一粒好种子。", author: "袁隆平" },
  { text: "知识、汗水、灵感、机遇。", author: "袁隆平" },
  { text: "电脑里种不出水稻。", author: "袁隆平" },
  { text: "我生来就是高山而非溪流。", author: "张桂梅" },
  { text: "只要还有一口气，就要站在讲台上。", author: "张桂梅" },
  { text: "一个女孩受教育，可以改变三代人。", author: "张桂梅" },
  { text: "千教万教教人求真，千学万学学做真人。", author: "陶行知" },
  { text: "捧着一颗心来，不带半根草去。", author: "陶行知" },
  // 英文励志汉译 / English inspirational in Chinese translation
  { text: "自信是成功的第一秘诀。", author: "爱默生" },
  { text: "时间就是金钱。", author: "富兰克林" },
  { text: "早睡早起，使人健康、富有、明智。", author: "富兰克林" },
  { text: "懒惰像生锈一样，比操劳更消耗身体。", author: "富兰克林" },
  { text: "成功并非终点，失败并非末日，唯有勇气长存。", author: "丘吉尔" },
  { text: "永不，永不，永不放弃。", author: "丘吉尔" },
  { text: "天才是百分之一的灵感加百分之九十九的汗水。", author: "爱迪生" },
  { text: "失败也是我需要的，它和成功对我一样有价值。", author: "爱迪生" },
  { text: "如果你希望成功，当以恒心为良友。", author: "爱迪生" },
  { text: "只要朝着阳光，便不会看见阴影。", author: "海伦·凯勒" },
  { text: "黑暗将使人更加珍惜光明，寂静将使人更加喜爱声音。", author: "海伦·凯勒" },
  { text: "我走得很慢，但我从不后退。", author: "林肯" },
  { text: "我们唯一需要恐惧的，就是恐惧本身。", author: "罗斯福" },
  { text: "凡是自强不息者，最终都会成功。", author: "歌德" },
  { text: "人生之要事在于确立伟大的目标与实现它的决心。", author: "歌德" },
  { text: "每一个不曾起舞的日子，都是对生命的辜负。", author: "尼采" },
  { text: "凡杀不死我的，必使我更强大。", author: "尼采" },
  { text: "弱者坐待时机，强者制造时机。", author: "居里夫人" },
  { text: "我们应该不虚度一生。", author: "居里夫人" },
  { text: "我们必须有坚韧不拔的精神。", author: "居里夫人" },
  { text: "世上只有一种英雄主义，就是看清生活后依然热爱生活。", author: "罗曼·罗兰" },
  { text: "人生不发行往返车票，一旦出发，绝不能返回。", author: "罗曼·罗兰" },
  { text: "从来没有人读书，只有人在书中读自己。", author: "罗曼·罗兰" },
  { text: "知识就是力量。", author: "培根" },
  { text: "读史使人明智，读诗使人灵秀。", author: "培根" },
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
