Pod::Spec.new do |s|
  s.name = 'PhoneCameraSetup'
  s.version = '1.0.0'
  s.summary = 'ProcureMate local camera setup transport'
  s.description = 'A bounded ephemeral HTTPS client pinned to an authenticated facility computer.'
  s.author = 'ProcureMate'
  s.homepage = 'https://www.procuremateai.com'
  s.license = { :type => 'Proprietary' }
  s.platforms = { :ios => '16.4' }
  s.source = { :git => 'https://github.com/ProcureMateLLC/procuremate.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
  s.swift_version = '5.0'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
