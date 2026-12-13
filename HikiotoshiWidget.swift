import WidgetKit
import SwiftUI

// 引落ナビ：ホーム画面のウィジェット
// アプリが App Group の共有領域に書いた「次の引落日・必要な金額」を表示するだけ。外部へは何も送らない。

private let appGroup = "group.com.k5wvk4n6pt.nyukinnavi"

struct NaviData: Codable {
    var next: String?      // 次の引落日 "2026-12-25"
    var amount: Int?       // その日までに必要な金額
    var label: String?     // 「必要な金額」または「引落額」
    var status: String?    // ok / short / warn / miss / ""
    var need: Int?         // 締め日までに入金が必要な合計
    var close: String?     // 締め日 "2027-01-24"
    var book: String?
    var books: Int?
    var at: String?

    static func load() -> NaviData? {
        guard let json = UserDefaults(suiteName: appGroup)?.string(forKey: "widget.v1"),
              let data = json.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(NaviData.self, from: data)
    }
}

struct NaviEntry: TimelineEntry {
    let date: Date
    let data: NaviData?
}

struct NaviProvider: TimelineProvider {
    func placeholder(in context: Context) -> NaviEntry {
        NaviEntry(date: Date(), data: NaviData(next: nil, amount: 30000, label: "必要な金額", status: "ok", need: 0, close: nil, book: "", books: 1, at: nil))
    }
    func getSnapshot(in context: Context, completion: @escaping (NaviEntry) -> Void) {
        completion(NaviEntry(date: Date(), data: NaviData.load() ?? placeholder(in: context).data))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<NaviEntry>) -> Void) {
        let data = NaviData.load()
        let cal = Calendar.current
        var entries = [NaviEntry(date: Date(), data: data)]
        // 「あと○日」を毎日0時に進める（1週間分）
        var day = cal.startOfDay(for: Date())
        for _ in 0..<7 {
            day = cal.date(byAdding: .day, value: 1, to: day)!
            entries.append(NaviEntry(date: day, data: data))
        }
        completion(Timeline(entries: entries, policy: .atEnd))
    }
}

// MARK: - 表示の部品

private func parseDay(_ s: String?) -> Date? {
    guard let s = s else { return nil }
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "ja_JP")
    f.dateFormat = "yyyy-MM-dd"
    return f.date(from: s)
}
private func md(_ d: Date) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "ja_JP")
    f.dateFormat = "M/d（E）"
    return f.string(from: d)
}
private func yen(_ v: Int?) -> String {
    let f = NumberFormatter()
    f.numberStyle = .decimal
    return "¥" + (f.string(from: NSNumber(value: v ?? 0)) ?? "0")
}
private func daysText(_ target: Date, from now: Date) -> String {
    let cal = Calendar.current
    let n = cal.dateComponents([.day], from: cal.startOfDay(for: now), to: cal.startOfDay(for: target)).day ?? 0
    return n <= 0 ? "今日" : "あと\(n)日"
}

private struct StatusChip: View {
    let status: String?
    var body: some View {
        let (text, color): (String, Color) = {
            switch status {
            case "short": return ("不足あり", Color(red: 0.86, green: 0.2, blue: 0.2))
            case "warn": return ("入金要", Color(red: 0.93, green: 0.55, blue: 0.1))
            case "miss": return ("残高未入力", Color(red: 0.93, green: 0.55, blue: 0.1))
            case "ok": return ("準備OK", Color(red: 0.13, green: 0.6, blue: 0.35))
            default: return ("", .clear)
            }
        }()
        if text.isEmpty { EmptyView() } else {
            Text(text).font(.system(size: 11, weight: .bold)).foregroundColor(.white)
                .padding(.horizontal, 6).padding(.vertical, 2)
                .background(Capsule().fill(color))
        }
    }
}

private let bgTop = Color(red: 0.24, green: 0.48, blue: 0.91)
private let bgBottom = Color(red: 0.12, green: 0.31, blue: 0.72)

struct NaviWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: NaviEntry

    var body: some View {
        content
            .foregroundColor(.white)
            .widgetBackground(LinearGradient(colors: [bgTop, bgBottom], startPoint: .top, endPoint: .bottom))
    }

    /// iOS 17 からは余白をシステムが付けるので、自分では付けない
    var pad: CGFloat {
        if #available(iOS 17.0, *) { return 0 }
        return 14
    }

    @ViewBuilder var content: some View {
        if let d = entry.data, let next = parseDay(d.next) {
            if family == .systemMedium {
                HStack(spacing: 12) {
                    main(d, next)
                    Divider().background(Color.white.opacity(0.4))
                    side(d)
                }.padding(pad)
            } else {
                main(d, next).padding(pad)
            }
        } else if entry.data != nil {
            VStack(alignment: .leading, spacing: 6) {
                Text("次の引落").font(.system(size: 13, weight: .semibold)).opacity(0.85)
                Text("予定はありません").font(.system(size: 16, weight: .bold))
                Spacer()
            }.frame(maxWidth: .infinity, alignment: .leading).padding(pad)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Text("引落ナビ").font(.system(size: 15, weight: .bold))
                Text("アプリを開くと、次の引落日と必要な金額がここに出ます").font(.system(size: 12)).opacity(0.9)
                Spacer()
            }.frame(maxWidth: .infinity, alignment: .leading).padding(pad)
        }
    }

    func main(_ d: NaviData, _ next: Date) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Text("次の引落").font(.system(size: 12, weight: .semibold)).opacity(0.85)
                Spacer(minLength: 0)
                StatusChip(status: d.status)
            }
            Text(md(next)).font(.system(size: 15, weight: .bold))
            Text(daysText(next, from: entry.date)).font(.system(size: 26, weight: .heavy)).minimumScaleFactor(0.7).lineLimit(1)
            Spacer(minLength: 2)
            Text(d.label ?? "必要な金額").font(.system(size: 11, weight: .semibold)).opacity(0.85)
            Text(yen(d.amount)).font(.system(size: 22, weight: .heavy)).minimumScaleFactor(0.6).lineLimit(1)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    func side(_ d: NaviData) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let c = parseDay(d.close) {
                Text(md(c) + "締めまでに").font(.system(size: 12, weight: .semibold)).opacity(0.85)
            }
            if (d.need ?? 0) > 0 {
                Text("入金が必要").font(.system(size: 13, weight: .bold))
                Text(yen(d.need)).font(.system(size: 22, weight: .heavy)).minimumScaleFactor(0.6).lineLimit(1)
                    .foregroundColor(Color(red: 1.0, green: 0.86, blue: 0.4))
            } else {
                Text("入金は不要です").font(.system(size: 15, weight: .bold))
            }
            Spacer(minLength: 0)
            if let b = d.book, !b.isEmpty, (d.books ?? 1) > 1 {
                Text("帳簿：" + b).font(.system(size: 11)).opacity(0.8).lineLimit(1)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension View {
    /// iOS 17 からはウィジェットの背景を containerBackground で指定する
    @ViewBuilder func widgetBackground<B: View>(_ bg: B) -> some View {
        if #available(iOS 17.0, *) {
            self.containerBackground(for: .widget) { bg }
        } else {
            self.background(bg)
        }
    }
}

@main
struct HikiotoshiWidget: Widget {
    let kind = "HikiotoshiWidget"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: NaviProvider()) { entry in
            NaviWidgetView(entry: entry)
        }
        .configurationDisplayName("次の引落")
        .description("次の引落日と、その日までに必要な金額を表示します。")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
