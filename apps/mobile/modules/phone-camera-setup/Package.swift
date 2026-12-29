// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "PhoneCameraSetupCore",
  platforms: [.macOS("15.0"), .iOS("18.0")],
  products: [.library(name: "PhoneCameraSetupCore", targets: ["PhoneCameraSetupCore"])],
  targets: [
    .target(name: "PhoneCameraSetupCore", path: "ios/Core"),
    .testTarget(
      name: "PhoneCameraSetupCoreTests", dependencies: ["PhoneCameraSetupCore"],
      path: "tests", exclude: ["integration"], resources: [.copy("fixtures")]
    )
  ]
)
