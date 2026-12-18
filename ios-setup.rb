# 引落ナビ：Xcodeプロジェクトに独自のSwiftファイルとiCloudの設定を登録する
require 'xcodeproj'

VERSION = '1.3.1'
path = 'ios/App/App.xcodeproj'
project = Xcodeproj::Project.open(path)
target = project.targets.find { |t| t.name == 'App' } or abort('エラー：App ターゲットが見つかりません')

group = project.main_group.children.find { |g| g.respond_to?(:path) && (g.path == 'App' || g.name == 'App') }
if group.nil? || !group.respond_to?(:new_reference)
  # Xcode 16 形式（フォルダ同期）の場合は、App フォルダに置いたファイルが自動で含まれる
  puts '注意：App グループが見つからないため、フォルダ同期として扱います'
else
  %w[NyukinNativePlugin.swift MainViewController.swift].each do |file|
    ref = group.files.find { |f| f.path == file } || group.new_reference(file)
    unless target.source_build_phase.files_references.include?(ref)
      target.add_file_references([ref])
      puts "追加：#{file}"
    end
  end
  group.files.find { |f| f.path == 'App.entitlements' } || group.new_reference('App.entitlements')
end

project.build_configurations.each { |c| c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0' }
target.build_configurations.each do |config|
  s = config.build_settings
  s['CODE_SIGN_ENTITLEMENTS'] = 'App/App.entitlements'
  s['TARGETED_DEVICE_FAMILY'] = '1'           # iPhoneのみ
  s['MARKETING_VERSION'] = VERSION
  s['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0'     # 2027年4月からiOS 15以上が必須
  s['ASSETCATALOG_COMPILER_APPICON_NAME'] = 'AppIcon'
  alt = %w[Pink Green Purple Orange].select { |c| File.exist?("AppIcon-#{c.downcase}-1024.png") }.map { |c| "AppIcon#{c}" }
  unless alt.empty?
    s['ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES'] = alt.join(' ')  # プレミアムで選べる色ちがいのアイコン
    s['ASSETCATALOG_COMPILER_INCLUDE_ALL_APPICON_ASSETS'] = 'YES'
  end
  s['INFOPLIST_KEY_CFBundleDisplayName'] = '引落ナビ'
end

# ホーム画面のウィジェット（WITH_WIDGET=1 のときだけ。App Group の準備が要る）
if ENV['WITH_WIDGET'] == '1'
  wname = 'HikiotoshiWidget'
  wt = project.targets.find { |t| t.name == wname } || project.new_target(:app_extension, wname, :ios, '15.0', nil, :swift)
  wgroup = project.main_group.children.find { |g| g.respond_to?(:path) && g.path == wname } || project.main_group.new_group(wname, wname)
  src = wgroup.files.find { |f| f.path == "#{wname}.swift" } || wgroup.new_reference("#{wname}.swift")
  wt.add_file_references([src]) unless wt.source_build_phase.files_references.include?(src)
  wgroup.files.find { |f| f.path == 'Info.plist' } || wgroup.new_reference('Info.plist')
  wgroup.files.find { |f| f.path == "#{wname}.entitlements" } || wgroup.new_reference("#{wname}.entitlements")
  %w[WidgetKit SwiftUI].each { |f| wt.add_system_framework(f) }
  wt.build_configurations.each do |c|
    b = c.build_settings
    b['PRODUCT_BUNDLE_IDENTIFIER'] = 'com.k5wvk4n6pt.nyukinnavi.widget'
    b['PRODUCT_NAME'] = '$(TARGET_NAME)'
    b['INFOPLIST_FILE'] = "#{wname}/Info.plist"
    b['GENERATE_INFOPLIST_FILE'] = 'NO'
    b['CODE_SIGN_ENTITLEMENTS'] = "#{wname}/#{wname}.entitlements"
    b['SWIFT_VERSION'] = '5.0'
    b['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0'
    b['TARGETED_DEVICE_FAMILY'] = '1'
    b['MARKETING_VERSION'] = VERSION
    b['CURRENT_PROJECT_VERSION'] = '1'
    b['VERSIONING_SYSTEM'] = 'apple-generic'
    b['SKIP_INSTALL'] = 'YES'
    b['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
    b['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
  end
  target.add_dependency(wt) unless target.dependencies.any? { |d| d.target == wt }
  embed = target.copy_files_build_phases.find { |ph| ph.name == 'Embed Foundation Extensions' } || target.new_copy_files_build_phase('Embed Foundation Extensions')
  embed.symbol_dst_subfolder_spec = :plug_ins
  unless embed.files_references.include?(wt.product_reference)
    bf = embed.add_file_reference(wt.product_reference, true)
    bf.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
  end
  puts 'ウィジェットを追加しました'
end

project.save
puts '保存：' + path
