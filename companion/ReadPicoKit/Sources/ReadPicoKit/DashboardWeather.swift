/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板天气取数。Open-Meteo 当前温度与当日区间，WMO 码映射成中文与图标族；
 * 只发一种请求、只解析一个响应，失败一律返回 nil，由调用方回落到看板 JSON 里的旧值。
 * Mac、iOS 与 CLI 共用这一份实现。
 *
 * English: Dashboard weather data. Open-Meteo supplies the current temperature and the
 * daily range; WMO codes map to Chinese text and an icon family. It sends exactly one
 * request and parses exactly one response; any failure returns nil so the caller can fall
 * back to the values already stored in the dashboard JSON. Mac, iOS and the CLI share it.
 *
 * 冻结：不写看板 JSON、不落盘、不缓存；渲染线程不等待它，取数一律在异步任务里。
 * Frozen: It never writes the dashboard JSON, never touches the disk and keeps no cache;
 * rendering never waits for it, so every fetch runs inside an async task.
 */

import Foundation

/// 取数城市：显示名加坐标。默认保定·徐水。
/// A fetch city: display name plus coordinates. The default is 保定·徐水.
public struct WeatherCity: Equatable, Sendable {
    /// 显示名，画在看板上 / display name shown on the board.
    public var name: String
    /// 纬度 / latitude.
    public var latitude: Double
    /// 经度 / longitude.
    public var longitude: Double

    public init(name: String, latitude: Double, longitude: Double) {
        self.name = name
        self.latitude = latitude
        self.longitude = longitude
    }

    /// 默认城市：保定·徐水。/ Default city: 保定·徐水.
    public static let defaultCity = WeatherCity(name: "保定·徐水", latitude: 39.02, longitude: 115.66)

    /// 常用城市表；`--city` 只认表里的名字，表外名字按默认城市取数、名字照原样显示。
    /// Known cities. `--city` matches this table; an unknown name fetches the default
    /// coordinates and keeps the typed name as the label.
    private static let known: [String: (Double, Double)] = [
        "保定": (38.87, 115.46),
        "保定·徐水": (39.02, 115.66),
        "北京": (39.90, 116.41),
        "上海": (31.23, 121.47),
        "广州": (23.13, 113.26),
        "深圳": (22.54, 114.06),
        "杭州": (30.27, 120.16),
        "南京": (32.06, 118.80),
        "成都": (30.57, 104.07),
        "重庆": (29.56, 106.55),
        "武汉": (30.59, 114.31),
        "西安": (34.34, 108.94),
        "天津": (39.13, 117.20),
        "苏州": (31.30, 120.59),
        "青岛": (36.07, 120.38),
        "长沙": (28.23, 112.94),
        "厦门": (24.48, 118.09),
        "昆明": (25.04, 102.72),
        "哈尔滨": (45.80, 126.53),
        "沈阳": (41.80, 123.43),
    ]

    /// 按名字取城市；不认识的名字沿用默认坐标，但保留用户输入的名字。
    /// Resolve a city by name; an unknown name keeps the default coordinates and the typed label.
    public static func named(_ name: String) -> WeatherCity {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .defaultCity }
        if let point = known[trimmed] {
            return WeatherCity(name: trimmed, latitude: point.0, longitude: point.1)
        }
        return WeatherCity(
            name: trimmed,
            latitude: defaultCity.latitude,
            longitude: defaultCity.longitude
        )
    }
}

/// 图标族：渲染器按它画矢量图标，不依赖彩色 emoji。
/// Icon family: the renderer draws vector icons from it and never relies on colour emoji.
public enum WeatherSymbol: String, Equatable, Sendable {
    /// 晴 / clear.
    case clear
    /// 晴间多云 / mainly clear with some cloud.
    case partlyCloudy
    /// 阴或多云 / overcast or cloudy.
    case cloudy
    /// 雾 / fog.
    case fog
    /// 雨 / rain.
    case rain
    /// 雪 / snow.
    case snow
    /// 雷 / thunder.
    case thunder
}

/// 一份天气快照；除地名外都可以缺，缺了画「—」。
/// One weather snapshot: everything but the place may be missing, and a missing value draws「—」.
public struct DashboardWeather: Equatable, Sendable {
    /// 地名 / the place label.
    public var place: String
    /// 当前温度（℃）/ current temperature in °C.
    public var temperature: Int?
    /// 当日最高温（℃）/ daily high in °C.
    public var high: Int?
    /// 当日最低温（℃）/ daily low in °C.
    public var low: Int?
    /// WMO 天气码 / the WMO weather code.
    public var code: Int?

    public init(place: String, temperature: Int? = nil, high: Int? = nil, low: Int? = nil, code: Int? = nil) {
        self.place = place
        self.temperature = temperature
        self.high = high
        self.low = low
        self.code = code
    }

    /// 是否有任何实测值；全空时看板只画占位符。
    /// Whether any real value is present; with none the board draws placeholders only.
    public var hasReading: Bool {
        temperature != nil || high != nil || low != nil || code != nil
    }

    /// 温度文字，例如「12°」；缺失画「—」。/ Temperature text such as「12°」, or「—」when absent.
    public var temperatureText: String {
        temperature.map { "\($0)°" } ?? "—"
    }

    /// 当日区间，例如「18° / 6°」；两端都在才显示。/ Daily range such as「18° / 6°」, only with both ends.
    public var rangeText: String {
        guard let high, let low else { return "—" }
        return "\(high)° / \(low)°"
    }

    /// 天气文字 / the weather summary.
    public var summary: String {
        DashboardWeather.summary(for: code)
    }

    /// 图标族；没有天气码时为 nil。/ Icon family, nil without a weather code.
    public var symbol: WeatherSymbol? {
        code.map(DashboardWeather.symbol(forCode:))
    }

    /// WMO 天气码 → 中文；未知码画「—」。
    /// WMO weather code to Chinese; an unknown code draws「—」.
    public static func summary(for code: Int?) -> String {
        guard let code else { return "—" }
        switch code {
        case 0: return "晴"
        case 1: return "晴间多云"
        case 2: return "多云"
        case 3: return "阴"
        case 45, 48: return "雾"
        case 51, 53, 55: return "毛毛雨"
        case 56, 57: return "冻雨"
        case 61: return "小雨"
        case 63: return "中雨"
        case 65: return "大雨"
        case 66, 67: return "冻雨"
        case 71: return "小雪"
        case 73: return "中雪"
        case 75: return "大雪"
        case 77: return "米雪"
        case 80, 81: return "阵雨"
        case 82: return "暴雨"
        case 85, 86: return "阵雪"
        case 95: return "雷阵雨"
        case 96, 99: return "雷暴冰雹"
        default: return "—"
        }
    }

    /// WMO 天气码 → 图标族 / WMO weather code to icon family.
    public static func symbol(forCode code: Int) -> WeatherSymbol {
        switch code {
        case 0: return .clear
        case 1, 2: return .partlyCloudy
        case 3: return .cloudy
        case 45, 48: return .fog
        case 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82: return .rain
        case 71, 73, 75, 77, 85, 86: return .snow
        case 95, 96, 99: return .thunder
        default: return .cloudy
        }
    }
}

/// Open-Meteo 取数；`fetch` 可注入，测试不联网。
/// Open-Meteo client; `fetch` is injectable so tests never touch the network.
public struct WeatherService: Sendable {
    /// 一次 HTTP 取数 / one HTTP fetch.
    public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    /// 当前天气与当日区间的端点。/ Endpoint for the current weather and the daily range.
    public static let endpoint = "https://api.open-meteo.com/v1/forecast"
    /// 单次请求的超时（秒）；超时即放弃，看板用旧值。
    /// Per-request timeout in seconds; on timeout the fetch gives up and the board keeps the old value.
    public static let timeout: TimeInterval = 8

    private let fetch: Fetch

    public init(fetch: @escaping Fetch = WeatherService.urlSessionFetch) {
        self.fetch = fetch
    }

    /// 默认取数走 URLSession 的异步接口。/ The default fetch uses URLSession's async API.
    public static let urlSessionFetch: Fetch = { request in
        try await URLSession.shared.data(for: request)
    }

    /// 拼请求地址；`timezone` 固定东八区，与设备摆放地一致。
    /// Build the request URL; the timezone is fixed to UTC+8 to match where the device lives.
    public static func url(for city: WeatherCity) -> URL? {
        var components = URLComponents(string: endpoint)
        components?.queryItems = [
            URLQueryItem(name: "latitude", value: String(format: "%.4f", city.latitude)),
            URLQueryItem(name: "longitude", value: String(format: "%.4f", city.longitude)),
            URLQueryItem(name: "current", value: "temperature_2m,weather_code"),
            URLQueryItem(name: "daily", value: "temperature_2m_max,temperature_2m_min"),
            URLQueryItem(name: "timezone", value: "Asia/Shanghai"),
            URLQueryItem(name: "forecast_days", value: "1"),
        ]
        return components?.url
    }

    /// 取一份快照；任何失败都返回 nil，调用方回落到看板里的旧值。
    /// Fetch one snapshot; any failure returns nil and the caller falls back to the stored values.
    public func current(city: WeatherCity = .defaultCity) async -> DashboardWeather? {
        guard let url = WeatherService.url(for: city) else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = WeatherService.timeout
        do {
            let (data, _) = try await fetch(request)
            return WeatherService.decode(data, place: city.name)
        } catch {
            return nil
        }
    }

    /// 纯解析：只读 Open-Meteo 的 `current` 与 `daily`，缺字段按缺省处理。
    /// Pure decode: reads Open-Meteo's `current` and `daily`, treating missing fields as absent.
    public static func decode(_ data: Data, place: String) -> DashboardWeather? {
        struct Payload: Decodable {
            struct Current: Decodable {
                let temperature_2m: Double?
                let weather_code: Int?
            }
            struct Daily: Decodable {
                let temperature_2m_max: [Double]?
                let temperature_2m_min: [Double]?
            }
            let current: Current?
            let daily: Daily?
        }
        guard let payload = try? JSONDecoder().decode(Payload.self, from: data) else { return nil }
        let weather = DashboardWeather(
            place: place,
            temperature: payload.current?.temperature_2m.map { Int($0.rounded()) },
            high: payload.daily?.temperature_2m_max?.first.map { Int($0.rounded()) },
            low: payload.daily?.temperature_2m_min?.first.map { Int($0.rounded()) },
            code: payload.current?.weather_code
        )
        return weather.hasReading ? weather : nil
    }
}

extension DashboardWeather {
    /// 看板区块里存下的旧值。/ The last values stored in a dashboard block.
    public init(block: DashboardDocument.Block, fallbackPlace: String) {
        let place = block.place?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.init(
            place: place.isEmpty ? fallbackPlace : place,
            temperature: block.temperature,
            high: block.high,
            low: block.low,
            code: block.code
        )
    }
}

extension DashboardDocument {
    /// 把一份快照写回文档的 weather 区块（没有就补一个），供下次离线渲染回退。
    /// Record a snapshot into the document's weather block, adding one when absent, so a later
    /// offline render has a fallback.
    public func recordingWeather(_ weather: DashboardWeather) -> DashboardDocument {
        var output = self
        if let index = output.blocks.firstIndex(where: {
            $0.type.lowercased() == Kind.weather.rawValue
        }) {
            // 快照里缺的字段不覆盖旧值：一次只拿到温度时，区间仍保留上一次的。
            // A missing field never overwrites the stored one: a temperature-only reading keeps the old range.
            if !weather.place.isEmpty { output.blocks[index].place = weather.place }
            if let value = weather.temperature { output.blocks[index].temperature = value }
            if let value = weather.high { output.blocks[index].high = value }
            if let value = weather.low { output.blocks[index].low = value }
            if let value = weather.code { output.blocks[index].code = value }
            return output
        }
        output.blocks.append(Block(
            type: Kind.weather.rawValue,
            place: weather.place,
            temperature: weather.temperature,
            high: weather.high,
            low: weather.low,
            code: weather.code
        ))
        return output
    }

    /// 文档里第一个 weather 区块。/ The document's first weather block.
    public var weatherBlock: Block? {
        blocks.first { $0.type.lowercased() == Kind.weather.rawValue }
    }
}

/// 天气快照缓存：同一个城市一小时内只取一次，定时推送因此不再等于定时取数。
/// 取数失败不写缓存，下一次仍会重试；读到的快照只按地名区分。
/// Weather snapshot cache: one fetch per city per hour, so a scheduled push no longer means a
/// scheduled fetch. A failed fetch is not cached and is retried next time; snapshots are keyed
/// by the city name only.
public actor WeatherSnapshotCache {
    /// 共享实例；App 与命令行都用它，一小时内第二次调用不会联网。
    /// Shared instance used by the app and the command line; a second call within the hour
    /// stays offline.
    public static let shared = WeatherSnapshotCache()

    /// 快照有效期（秒）/ how long a snapshot stays valid, in seconds.
    public static let lifetime: TimeInterval = 3600

    private struct Entry {
        let weather: DashboardWeather
        let fetchedAt: Date
    }

    private var entries: [String: Entry] = [:]
    private let service: WeatherService
    private let now: @Sendable () -> Date

    /// `service` 与 `now` 可注入，测试不联网也不依赖真实时间。
    /// `service` and `now` are injectable, so tests neither go online nor depend on the clock.
    public init(service: WeatherService = WeatherService(), now: @escaping @Sendable () -> Date = Date.init) {
        self.service = service
        self.now = now
    }

    /// 有效期内的快照直接复用；过期或没有时联网取一份，成功才缓存。
    /// A snapshot within its lifetime is reused; otherwise one is fetched and cached on success.
    public func current(city: WeatherCity = .defaultCity) async -> DashboardWeather? {
        if let entry = entries[city.name], now().timeIntervalSince(entry.fetchedAt) < Self.lifetime {
            return entry.weather
        }
        guard let weather = await service.current(city: city) else { return nil }
        entries[city.name] = Entry(weather: weather, fetchedAt: now())
        return weather
    }

    /// 丢掉缓存，下一次调用必定联网。/ Drop the cache so the next call goes online.
    public func invalidate() {
        entries.removeAll()
    }
}
