import Foundation
import UIKit
import Capacitor
import StoreKit
import WidgetKit
import LocalAuthentication
import Vision
import VisionKit
import PhotosUI

/// 引落ナビのアプリ版だけの機能
/// - 端末の設定領域（UserDefaults）への二重保存
/// - iCloud キー値ストアへの自動バックアップ（全帳簿で数十KB程度。上限1MB）
/// - バックアップファイルの共有シート
/// - プレミアム（買い切りのアプリ内課金・StoreKit 2）の購入・復元・確認
@objc(NyukinNativePlugin)
public class NyukinNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NyukinNativePlugin"
    public let jsName = "NyukinNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "storeGetAll", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cloudStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cloudSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cloudGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "proStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "proPurchase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "proRestore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "iconGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "iconSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "askReview", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "widgetSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scanReceipt", returnType: CAPPluginReturnPromise)
    ]
    private let iconNames: [String: String] = ["pink": "AppIconPink", "green": "AppIconGreen", "purple": "AppIconPurple", "orange": "AppIconOrange"]
    /// App Store Connect で作る「非消耗型」のアプリ内課金の製品ID
    private let proID = "com.k5wvk4n6pt.nyukinnavi.pro"
    private var updatesTask: Task<Void, Never>?

    private let defaults = UserDefaults.standard
    private let prefix = "nyukin.store."
    private let kv = NSUbiquitousKeyValueStore.default

    override public func load() {
        kv.synchronize()
        // アプリが裏に回った・戻ったことを画面側に知らせる（ロック用）
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(appDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(appWillEnterForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
        if #available(iOS 15.0, *) {
            // 別の端末での購入・返金などの知らせを受け取って完了させる
            updatesTask = Task.detached {
                for await result in Transaction.updates {
                    if case .verified(let transaction) = result { await transaction.finish() }
                }
            }
        }
    }

    // MARK: Face ID / パスコードのロック（端末の中だけで確かめる。結果だけを返す）

    private var coverView: UIView?
    /// ロックがオンか（画面側の設定 kakeibo.meta.v1 の "lock"）
    private func lockOn() -> Bool {
        guard let text = defaults.string(forKey: prefix + "kakeibo.meta.v1"), let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return (obj["lock"] as? Bool) == true
    }
    @objc private func appDidEnterBackground() {
        notifyListeners("appState", data: ["active": false])
        guard lockOn() else { return }
        // アプリの切り替え画面に家計が映らないよう、すぐに覆う（画面側の表示が間に合わなくても隠れる）
        DispatchQueue.main.async {
            guard self.coverView == nil, let root = self.bridge?.viewController?.view else { return }
            let v = UIView(frame: root.bounds)
            v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            v.backgroundColor = UIColor.systemBackground
            root.addSubview(v)
            self.coverView = v
        }
    }
    @objc private func appWillEnterForeground() {
        notifyListeners("appState", data: ["active": true])
        // 画面側のロック画面が出るまで少し待ってから外す
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
            self.coverView?.removeFromSuperview()
            self.coverView = nil
        }
    }

    @objc func authAvailable(_ call: CAPPluginCall) {
        let ctx = LAContext()
        var err: NSError?
        let ok = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err)
        var kind = "passcode"
        if ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            switch ctx.biometryType {
            case .faceID: kind = "faceid"
            case .touchID: kind = "touchid"
            default: kind = "passcode"
            }
        }
        call.resolve(["available": ok, "kind": kind])
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        let ctx = LAContext()
        ctx.localizedCancelTitle = "やめる"
        var err: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            call.resolve(["ok": false, "available": false]); return
        }
        let reason = call.getString("reason") ?? "引落ナビを開きます"
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
            DispatchQueue.main.async { call.resolve(["ok": ok, "available": true]) }
        }
    }

    // MARK: レシートの読み取り（iPhoneの中の文字認識だけを使う。写真は保存も送信もしない）

    private var scanCall: CAPPluginCall?

    @objc func scanReceipt(_ call: CAPPluginCall) {
        guard #available(iOS 16.0, *) else { call.resolve(["ok": false, "reason": "os"]); return }
        let source = call.getString("source") ?? "camera"
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController else { call.resolve(["ok": false, "reason": "error"]); return }
            if self.scanCall != nil { call.resolve(["ok": false, "reason": "busy"]); return }
            self.scanCall = call
            if source == "camera" {
                guard VNDocumentCameraViewController.isSupported else { self.scanCall = nil; call.resolve(["ok": false, "reason": "camera"]); return }
                let cam = VNDocumentCameraViewController()
                cam.delegate = self
                vc.present(cam, animated: true)
            } else {
                var conf = PHPickerConfiguration()
                conf.filter = .images
                conf.selectionLimit = 1
                let picker = PHPickerViewController(configuration: conf)
                picker.delegate = self
                vc.present(picker, animated: true)
            }
        }
    }

    private func finishScan(_ data: [String: Any]) {
        let call = scanCall
        scanCall = nil
        DispatchQueue.main.async { call?.resolve(data) }
    }

    /// 写真の文字を読み取り、1まとまりずつ [文字, x, y, 幅, 高さ]（左上が0・全体が1）で返す
    fileprivate func recognize(_ image: UIImage) {
        guard #available(iOS 16.0, *), let cg = image.cgImage else { finishScan(["ok": false, "reason": "error"]); return }
        let orient: CGImagePropertyOrientation
        switch image.imageOrientation {
        case .down: orient = .down
        case .left: orient = .left
        case .right: orient = .right
        case .upMirrored: orient = .upMirrored
        case .downMirrored: orient = .downMirrored
        case .leftMirrored: orient = .leftMirrored
        case .rightMirrored: orient = .rightMirrored
        default: orient = .up
        }
        let req = VNRecognizeTextRequest { [weak self] req, err in
            guard let self = self else { return }
            guard err == nil, let obs = req.results as? [VNRecognizedTextObservation] else { self.finishScan(["ok": false, "reason": "error"]); return }
            var lines: [[Any]] = []
            for o in obs {
                guard let t = o.topCandidates(1).first?.string else { continue }
                let b = o.boundingBox
                lines.append([t, Double(b.origin.x), Double(1 - b.origin.y - b.height), Double(b.width), Double(b.height)])
            }
            self.finishScan(["ok": true, "lines": lines])
        }
        req.revision = VNRecognizeTextRequestRevision3
        req.recognitionLevel = .accurate
        req.usesLanguageCorrection = true
        req.recognitionLanguages = ["ja-JP", "en-US"]
        DispatchQueue.global(qos: .userInitiated).async {
            do { try VNImageRequestHandler(cgImage: cg, orientation: orient, options: [:]).perform([req]) }
            catch { self.finishScan(["ok": false, "reason": "error"]) }
        }
    }

    // MARK: ホーム画面のウィジェット（App Group の共有領域に書く。外部へは送らない）

    /// ウィジェットと共有する場所（Apple Developer で作る App Group と同じ名前）
    static let appGroup = "group.com.k5wvk4n6pt.nyukinnavi"

    @objc func widgetSet(_ call: CAPPluginCall) {
        guard let json = call.getString("json") else { call.reject("json がありません"); return }
        guard let shared = UserDefaults(suiteName: NyukinNativePlugin.appGroup) else { call.resolve(["ok": false]); return }
        shared.set(json, forKey: "widget.v1")
        if #available(iOS 14.0, *) { WidgetCenter.shared.reloadAllTimelines() }
        call.resolve(["ok": true])
    }

    // MARK: ホーム画面のアイコン（プレミアム・アプリの色とそろえる）

    @objc func iconGet(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let app = UIApplication.shared
            let current = self.iconNames.first(where: { $0.value == app.alternateIconName })?.key ?? "blue"
            call.resolve(["supported": app.supportsAlternateIcons, "name": current])
        }
    }

    @objc func iconSet(_ call: CAPPluginCall) {
        let name = call.getString("name") ?? "blue"
        DispatchQueue.main.async {
            let app = UIApplication.shared
            guard app.supportsAlternateIcons else {
                call.resolve(["ok": false])
                return
            }
            let target = self.iconNames[name]  // ブルーは nil（元のアイコン）
            if app.alternateIconName == target {
                call.resolve(["ok": true])
                return
            }
            app.setAlternateIconName(target) { error in
                call.resolve(["ok": error == nil])
            }
        }
    }

    // MARK: プレミアム（アプリ内課金）

    @available(iOS 15.0, *)
    private func ownsPro() async -> Bool {
        for await result in Transaction.currentEntitlements {
            if case .verified(let transaction) = result, transaction.productID == proID, transaction.revocationDate == nil {
                return true
            }
        }
        return false
    }

    @objc func proStatus(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            call.resolve(["owned": false, "available": false, "price": ""])
            return
        }
        Task {
            let owned = await self.ownsPro()
            let product = try? await Product.products(for: [self.proID]).first
            call.resolve(["owned": owned, "available": product != nil, "price": product?.displayPrice ?? ""])
        }
    }

    @objc func proPurchase(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            call.resolve(["owned": false, "reason": "このiPhoneのiOSでは購入できません（iOS 15以降が必要です）"])
            return
        }
        Task {
            do {
                guard let product = try await Product.products(for: [self.proID]).first else {
                    call.resolve(["owned": false, "reason": "notfound"])
                    return
                }
                let result = try await product.purchase()
                switch result {
                case .success(let verification):
                    if case .verified(let transaction) = verification {
                        await transaction.finish()
                        call.resolve(["owned": true])
                    } else {
                        call.resolve(["owned": false, "reason": "購入を確認できませんでした"])
                    }
                case .userCancelled:
                    call.resolve(["owned": false, "reason": "cancelled"])
                case .pending:
                    call.resolve(["owned": false, "reason": "pending"])
                @unknown default:
                    call.resolve(["owned": false, "reason": "unknown"])
                }
            } catch {
                call.resolve(["owned": false, "reason": error.localizedDescription])
            }
        }
    }

    @objc func proRestore(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            call.resolve(["owned": false])
            return
        }
        Task {
            try? await AppStore.sync()
            call.resolve(["owned": await self.ownsPro()])
        }
    }

    // MARK: 端末の設定領域

    @objc func storeGetAll(_ call: CAPPluginCall) {
        var items: [String: String] = [:]
        for (key, value) in defaults.dictionaryRepresentation() where key.hasPrefix(prefix) {
            if let text = value as? String {
                items[String(key.dropFirst(prefix.count))] = text
            }
        }
        call.resolve(["items": items])
    }

    @objc func storeSet(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let value = call.getString("value") else {
            call.reject("key と value が必要です")
            return
        }
        defaults.set(value, forKey: prefix + key)
        call.resolve()
    }

    @objc func storeRemove(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("key が必要です")
            return
        }
        defaults.removeObject(forKey: prefix + key)
        call.resolve()
    }

    // MARK: iCloud

    @objc func cloudStatus(_ call: CAPPluginCall) {
        call.resolve(["available": FileManager.default.ubiquityIdentityToken != nil])
    }

    @objc func cloudSet(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let value = call.getString("value") else {
            call.reject("key と value が必要です")
            return
        }
        guard FileManager.default.ubiquityIdentityToken != nil else {
            call.resolve(["ok": false, "reason": "iCloudにサインインしていません"])
            return
        }
        if value.utf8.count > 1_000_000 {
            call.resolve(["ok": false, "reason": "データが大きすぎます"])
            return
        }
        kv.set(value, forKey: key)
        kv.synchronize()
        call.resolve(["ok": true])
    }

    @objc func cloudGet(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("key が必要です")
            return
        }
        kv.synchronize()
        if let value = kv.string(forKey: key) {
            call.resolve(["value": value])
        } else {
            call.resolve([:])
        }
    }

    // MARK: App Storeの評価のお願い（Apple純正の画面。出すかどうか・回数はiOSが決める）

    @objc func askReview(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let scene = UIApplication.shared.connectedScenes
                .first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene
            if let scene = scene {
                SKStoreReviewController.requestReview(in: scene)
            }
            call.resolve(["ok": scene != nil])
        }
    }

    // MARK: 共有シート

    @objc func shareText(_ call: CAPPluginCall) {
        guard let filename = call.getString("filename"), let text = call.getString("text") else {
            call.reject("filename と text が必要です")
            return
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(filename)
        do {
            try text.write(to: url, atomically: true, encoding: .utf8)
        } catch {
            call.reject("ファイルを作れませんでした")
            return
        }
        DispatchQueue.main.async {
            guard let viewController = self.bridge?.viewController else {
                call.reject("画面が見つかりません")
                return
            }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.completionWithItemsHandler = { _, completed, _, _ in
                call.resolve(["completed": completed])
            }
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = viewController.view
                popover.sourceRect = CGRect(x: viewController.view.bounds.midX, y: viewController.view.bounds.maxY - 80, width: 1, height: 1)
            }
            viewController.present(sheet, animated: true)
        }
    }
}

extension NyukinNativePlugin: VNDocumentCameraViewControllerDelegate {
    public func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
        let image: UIImage? = scan.pageCount > 0 ? scan.imageOfPage(at: 0) : nil
        controller.dismiss(animated: true)
        if let image = image { recognize(image) } else { finishScan(["ok": false, "reason": "cancel"]) }
    }
    public func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
        controller.dismiss(animated: true)
        finishScan(["ok": false, "reason": "cancel"])
    }
    public func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
        controller.dismiss(animated: true)
        finishScan(["ok": false, "reason": "camera"])
    }
}

extension NyukinNativePlugin: PHPickerViewControllerDelegate {
    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let item = results.first?.itemProvider, item.canLoadObject(ofClass: UIImage.self) else {
            finishScan(["ok": false, "reason": "cancel"]); return
        }
        item.loadObject(ofClass: UIImage.self) { [weak self] obj, _ in
            guard let self = self else { return }
            if let image = obj as? UIImage { self.recognize(image) } else { self.finishScan(["ok": false, "reason": "error"]) }
        }
    }
}
