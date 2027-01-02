#!/bin/bash
# 引落ナビ：iPhoneアプリのプロジェクトを組み立てる（Codemagic の Mac 上で実行）
# リポジトリはフォルダなし（iPhoneからアップロードできるように）なので、ここで並べ直す。
set -euo pipefail

echo "== 1. アプリの画面ファイルを www/ に集める"
rm -rf www && mkdir www
cp index.html app.js calc.js native.js hero.png icon-*-180.png logo-*.png oa-*.png www/

echo "== 2. iOSプロジェクトを作る"
rm -rf ios
npx cap add ios

APP=ios/App/App
echo "== 2b. 部品（Pods）も iOS 15 以上で組み立てる（Xcode 27 は iOS 15 未満を失敗にするため）"
POD=ios/App/Podfile
if [ -f "$POD" ]; then
  sed -i '' "s/^platform :ios, '[0-9.]*'/platform :ios, '15.0'/" "$POD"
  if ! grep -q "IPHONEOS_DEPLOYMENT_TARGET" "$POD"; then
    cat >> "$POD" <<'RUBY'

# 引落ナビ：すべての部品を iOS 15.0 以上にそろえる
post_integrate do |installer|
  installer.pods_project.targets.each do |t|
    t.build_configurations.each do |c|
      v = c.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
      c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0' if v.nil? || v.to_f < 15.0
    end
  end
  installer.pods_project.save
end
RUBY
  fi
  grep -n "platform :ios" "$POD" || true
fi
echo "== 3. 独自機能（Swift）と iCloud の設定を入れる"
cp NyukinNativePlugin.swift MainViewController.swift "$APP/"
cp App.entitlements "$APP/App.entitlements"

# 起動画面を独自機能つきの画面に差し替える
STORY="$APP/Base.lproj/Main.storyboard"
sed -i '' 's/customClass="CAPBridgeViewController" customModule="Capacitor"/customClass="MainViewController" customModule="App" customModuleProvider="target"/' "$STORY"
if ! grep -q 'customClass="MainViewController"' "$STORY"; then
  echo "エラー：Main.storyboard を書きかえられませんでした" >&2
  grep -n "customClass" "$STORY" >&2 || true
  exit 1
fi

if [ "${WITH_WIDGET:-0}" = "1" ]; then
  echo "== 3b. ホーム画面のウィジェット"
  W=ios/App/HikiotoshiWidget
  mkdir -p "$W"
  cp HikiotoshiWidget.swift "$W/HikiotoshiWidget.swift"
  cp HikiotoshiWidget-Info.plist "$W/Info.plist"
  cp HikiotoshiWidget.entitlements "$W/HikiotoshiWidget.entitlements"
  # アプリ本体にも、ウィジェットと共有する App Group を付ける
  /usr/libexec/PlistBuddy -c "Add :com.apple.security.application-groups array" "$APP/App.entitlements"
  /usr/libexec/PlistBuddy -c "Add :com.apple.security.application-groups:0 string group.com.k5wvk4n6pt.nyukinnavi" "$APP/App.entitlements"
fi

echo "== 4. アイコン"
ICON="$APP/Assets.xcassets/AppIcon.appiconset"
rm -f "$ICON"/*.png
cp AppIcon-1024.png "$ICON/AppIcon-1024.png"
cat > "$ICON/Contents.json" <<'JSON'
{
  "images" : [
    { "filename" : "AppIcon-1024.png", "idiom" : "universal", "platform" : "ios", "size" : "1024x1024" }
  ],
  "info" : { "author" : "xcode", "version" : 1 }
}
JSON

# プレミアムで選べる色ちがいのアイコン（別アイコン）
for C in pink green purple orange; do
  [ -f "AppIcon-$C-1024.png" ] || continue
  N="AppIcon$(echo "${C:0:1}" | tr a-z A-Z)${C:1}"
  SET="$APP/Assets.xcassets/$N.appiconset"
  mkdir -p "$SET"
  cp "AppIcon-$C-1024.png" "$SET/$N-1024.png"
  cat > "$SET/Contents.json" <<JSON
{
  "images" : [
    { "filename" : "$N-1024.png", "idiom" : "universal", "platform" : "ios", "size" : "1024x1024" }
  ],
  "info" : { "author" : "xcode", "version" : 1 }
}
JSON
done

echo "== 5. Info.plist"
PL="$APP/Info.plist"
PB=/usr/libexec/PlistBuddy
setp () { $PB -c "Set :$1 $3" "$PL" 2>/dev/null || $PB -c "Add :$1 $2 $3" "$PL"; }
setp CFBundleDisplayName string "引落ナビ"
setp CFBundleDevelopmentRegion string "ja"
setp ITSAppUsesNonExemptEncryption bool false
setp NSFaceIDUsageDescription string "引落ナビを開くときの本人確認（Face ID）に使います"
setp NSCameraUsageDescription string "レシートを撮って、金額や日付を読み取るために使います（写真は保存・送信しません）"
$PB -c "Delete :UISupportedInterfaceOrientations" "$PL" 2>/dev/null || true
$PB -c "Add :UISupportedInterfaceOrientations array" "$PL"
$PB -c "Add :UISupportedInterfaceOrientations:0 string UIInterfaceOrientationPortrait" "$PL"
$PB -c "Delete :UISupportedInterfaceOrientations~ipad" "$PL" 2>/dev/null || true

echo "== 6. Xcodeプロジェクトにファイルと設定を登録"
ruby ios-setup.rb

echo "== 7. 最終の同期"
npx cap sync ios
echo "== 完了"
