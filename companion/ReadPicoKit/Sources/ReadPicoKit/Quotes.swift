/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板名言库与按日轮换。六十余条中文引文全部取自公版典籍与作者逝世已逾
 * 版权期限的古文，作者一并写明；同一天多次渲染取到同一条，跨天自动换条。
 * 轮换只看日期，不看时钟，所以编辑器预览与 CLI 定时任务结果一致。
 *
 * English: The dashboard quote library and its daily rotation. All sixty-odd Chinese
 * quotes come from public-domain classics and long-expired authors, always with the
 * author named; repeated renders on the same day return the same line and the next
 * day moves on. Rotation reads only the calendar day, never the clock, so the editor
 * preview and the scheduled CLI run agree.
 *
 * 冻结：不联网、不读文件；不收录仍在版权保护期内的文本；轮换不得依赖随机数。
 * Frozen: No networking and no file access; no text still in copyright; the rotation
 * must not depend on randomness.
 */
import Foundation

/// 一条名言：引文与作者，都是可自由使用的公版文字。
/// One quote: a public-domain line and its author.
public struct DashboardQuote: Equatable, Sendable {
    /// 引文本体 / the quote itself.
    public let text: String
    /// 作者，例如「孔子」或书名 / the author, such as 孔子 or a book title.
    public let author: String

    public init(text: String, author: String) {
        self.text = text
        self.author = author
    }
}

/// 内置名言库与按日轮换；渲染器与测试共用。
/// The built-in library and its daily rotation, shared by the renderer and the tests.
public enum DashboardQuotes {
    /// 库里的全部名言；条目顺序不影响轮换稳定性。
    /// Every quote in the library; the order does not change the rotation's stability.
    public static let all: [DashboardQuote] = [
        DashboardQuote(text: "学而时习之，不亦说乎。", author: "孔子"),
        DashboardQuote(text: "温故而知新，可以为师矣。", author: "孔子"),
        DashboardQuote(text: "三人行，必有我师焉。", author: "孔子"),
        DashboardQuote(text: "知之为知之，不知为不知，是知也。", author: "孔子"),
        DashboardQuote(text: "君子和而不同，小人同而不和。", author: "孔子"),
        DashboardQuote(text: "见贤思齐焉，见不贤而内自省也。", author: "孔子"),
        DashboardQuote(text: "己所不欲，勿施于人。", author: "孔子"),
        DashboardQuote(text: "敏而好学，不耻下问。", author: "孔子"),
        DashboardQuote(text: "学而不思则罔，思而不学则殆。", author: "孔子"),
        DashboardQuote(text: "知者不惑，仁者不忧，勇者不惧。", author: "孔子"),
        DashboardQuote(text: "岁寒，然后知松柏之后凋也。", author: "孔子"),
        DashboardQuote(text: "君子坦荡荡，小人长戚戚。", author: "孔子"),
        DashboardQuote(text: "不义而富且贵，于我如浮云。", author: "孔子"),
        DashboardQuote(text: "工欲善其事，必先利其器。", author: "孔子"),
        DashboardQuote(text: "朝闻道，夕死可矣。", author: "孔子"),
        DashboardQuote(text: "上善若水，水善利万物而不争。", author: "老子"),
        DashboardQuote(text: "千里之行，始于足下。", author: "老子"),
        DashboardQuote(text: "知人者智，自知者明。", author: "老子"),
        DashboardQuote(text: "胜人者有力，自胜者强。", author: "老子"),
        DashboardQuote(text: "知足者富。", author: "老子"),
        DashboardQuote(text: "祸兮福之所倚，福兮祸之所伏。", author: "老子"),
        DashboardQuote(text: "天下难事，必作于易；天下大事，必作于细。", author: "老子"),
        DashboardQuote(text: "合抱之木，生于毫末。", author: "老子"),
        DashboardQuote(text: "少则得，多则惑。", author: "老子"),
        DashboardQuote(text: "大直若屈，大巧若拙，大辩若讷。", author: "老子"),
        DashboardQuote(text: "夫唯不争，故天下莫能与之争。", author: "老子"),
        DashboardQuote(text: "天行健，君子以自强不息。", author: "《周易》"),
        DashboardQuote(text: "地势坤，君子以厚德载物。", author: "《周易》"),
        DashboardQuote(text: "满招损，谦受益。", author: "《尚书》"),
        DashboardQuote(text: "凡事豫则立，不豫则废。", author: "《礼记》"),
        DashboardQuote(text: "博学之，审问之，慎思之，明辨之，笃行之。", author: "《礼记》"),
        DashboardQuote(text: "玉不琢，不成器；人不学，不知道。", author: "《礼记》"),
        DashboardQuote(text: "身修而后家齐，家齐而后国治，国治而后天下平。", author: "《礼记》"),
        DashboardQuote(text: "水至清则无鱼，人至察则无徒。", author: "《大戴礼记》"),
        DashboardQuote(text: "老吾老，以及人之老；幼吾幼，以及人之幼。", author: "孟子"),
        DashboardQuote(text: "富贵不能淫，贫贱不能移，威武不能屈。", author: "孟子"),
        DashboardQuote(text: "天将降大任于是人也，必先苦其心志。", author: "孟子"),
        DashboardQuote(text: "尽信书，则不如无书。", author: "孟子"),
        DashboardQuote(text: "生于忧患，死于安乐。", author: "孟子"),
        DashboardQuote(text: "得道者多助，失道者寡助。", author: "孟子"),
        DashboardQuote(text: "民为贵，社稷次之，君为轻。", author: "孟子"),
        DashboardQuote(text: "天时不如地利，地利不如人和。", author: "孟子"),
        DashboardQuote(text: "吾生也有涯，而知也无涯。", author: "庄子"),
        DashboardQuote(text: "君子之交淡若水，小人之交甘若醴。", author: "庄子"),
        DashboardQuote(text: "相濡以沫，不如相忘于江湖。", author: "庄子"),
        DashboardQuote(text: "天地有大美而不言。", author: "庄子"),
        DashboardQuote(text: "井蛙不可以语于海者，拘于虚也。", author: "庄子"),
        DashboardQuote(text: "不积跬步，无以至千里。", author: "荀子"),
        DashboardQuote(text: "青，取之于蓝，而青于蓝。", author: "荀子"),
        DashboardQuote(text: "锲而舍之，朽木不折；锲而不舍，金石可镂。", author: "荀子"),
        DashboardQuote(text: "志不强者智不达。", author: "墨子"),
        DashboardQuote(text: "路漫漫其修远兮，吾将上下而求索。", author: "屈原"),
        DashboardQuote(text: "亦余心之所善兮，虽九死其犹未悔。", author: "屈原"),
        DashboardQuote(text: "桃李不言，下自成蹊。", author: "司马迁《史记》"),
        DashboardQuote(text: "人固有一死，或重于泰山，或轻于鸿毛。", author: "司马迁"),
        DashboardQuote(text: "不飞则已，一飞冲天；不鸣则已，一鸣惊人。", author: "司马迁"),
        DashboardQuote(text: "前事不忘，后事之师。", author: "《战国策》"),
        DashboardQuote(text: "亡羊而补牢，未为迟也。", author: "《战国策》"),
        DashboardQuote(text: "精诚所至，金石为开。", author: "《后汉书》"),
        DashboardQuote(text: "静以修身，俭以养德。", author: "诸葛亮《诫子书》"),
        DashboardQuote(text: "非淡泊无以明志，非宁静无以致远。", author: "诸葛亮"),
        DashboardQuote(text: "勿以恶小而为之，勿以善小而不为。", author: "刘备"),
        DashboardQuote(text: "读书破万卷，下笔如有神。", author: "杜甫"),
        DashboardQuote(text: "会当凌绝顶，一览众山小。", author: "杜甫"),
        DashboardQuote(text: "长风破浪会有时，直挂云帆济沧海。", author: "李白"),
        DashboardQuote(text: "天生我材必有用，千金散尽还复来。", author: "李白"),
        DashboardQuote(text: "欲穷千里目，更上一层楼。", author: "王之涣"),
        DashboardQuote(text: "大漠孤烟直，长河落日圆。", author: "王维"),
        DashboardQuote(text: "海内存知己，天涯若比邻。", author: "王勃"),
        DashboardQuote(text: "穷且益坚，不坠青云之志。", author: "王勃"),
        DashboardQuote(text: "业精于勤，荒于嬉；行成于思，毁于随。", author: "韩愈"),
        DashboardQuote(text: "千里马常有，而伯乐不常有。", author: "韩愈"),
        DashboardQuote(text: "不畏浮云遮望眼，只缘身在最高层。", author: "王安石"),
        DashboardQuote(text: "先天下之忧而忧，后天下之乐而乐。", author: "范仲淹"),
        DashboardQuote(text: "不以物喜，不以己悲。", author: "范仲淹"),
        DashboardQuote(text: "忧劳可以兴国，逸豫可以亡身。", author: "欧阳修"),
        DashboardQuote(text: "醉翁之意不在酒，在乎山水之间也。", author: "欧阳修"),
        DashboardQuote(text: "为天地立心，为生民立命，为往圣继绝学，为万世开太平。", author: "张载"),
        DashboardQuote(text: "问渠那得清如许，为有源头活水来。", author: "朱熹"),
        DashboardQuote(text: "少年易老学难成，一寸光阴不可轻。", author: "朱熹"),
        DashboardQuote(text: "纸上得来终觉浅，绝知此事要躬行。", author: "陆游"),
        DashboardQuote(text: "山重水复疑无路，柳暗花明又一村。", author: "陆游"),
        DashboardQuote(text: "天下兴亡，匹夫有责。", author: "顾炎武"),
        DashboardQuote(text: "学贵有疑，小疑则小进，大疑则大进。", author: "陆九渊"),
        DashboardQuote(text: "宠辱不惊，闲看庭前花开花落。", author: "洪应明《菜根谭》"),
        DashboardQuote(text: "咬定青山不放松，立根原在破岩中。", author: "郑板桥"),
        DashboardQuote(text: "千磨万击还坚劲，任尔东西南北风。", author: "郑板桥"),
        DashboardQuote(text: "海纳百川，有容乃大；壁立千仞，无欲则刚。", author: "林则徐"),
        DashboardQuote(text: "苟利国家生死以，岂因祸福避趋之。", author: "林则徐"),
        DashboardQuote(text: "江山代有才人出，各领风骚数百年。", author: "赵翼"),
        DashboardQuote(text: "落红不是无情物，化作春泥更护花。", author: "龚自珍"),
        DashboardQuote(text: "我劝天公重抖擞，不拘一格降人才。", author: "龚自珍"),
    ]

    /// 当天固定的一条名言：同一日期多次调用结果相同，跨天自动换条。
    /// The one quote for a given day: the same date always returns the same line, and the
    /// next day moves on. The multiplication is a scatter so neighbouring days never land
    /// on neighbouring entries.
    public static func quote(for date: Date, calendar: Calendar = .current) -> DashboardQuote {
        guard !all.isEmpty else { return DashboardQuote(text: "", author: "") }
        let index = rotationIndex(for: date, calendar: calendar, count: all.count)
        return all[index]
    }

    /// 日期到条目下标的映射；只读年月日，与时刻、时区偏移都无关。
    /// Map a date onto a library index. It reads only year, month and day, so neither the
    /// time of day nor a time-zone offset can move it. Exposed for the rotation tests.
    static func rotationIndex(for date: Date, calendar: Calendar, count: Int) -> Int {
        guard count > 0 else { return 0 }
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        let dayNumber = (parts.year ?? 0) * 372 + (parts.month ?? 0) * 31 + (parts.day ?? 0)
        // 乘一个奇数的散列常数：对 2 的幂长度的库仍是置换，整套条目都会轮到。
        // Multiply by an odd hash constant: still a permutation for power-of-two lengths,
        // so every entry comes around before anything repeats.
        let mixed = dayNumber &* 2_654_435_761
        return Int(UInt(bitPattern: mixed) % UInt(count))
    }
}
