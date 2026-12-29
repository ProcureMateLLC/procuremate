import CryptoKit
import Foundation
import Security
import XCTest
@testable import PhoneCameraSetupCore

final class PinnedSetupTests: XCTestCase {
  let now = Date(timeIntervalSince1970: 1790380800) // 2026-09-26 00:00 UTC

  func fixture(_ name: String) throws -> Data {
    try Data(contentsOf: XCTUnwrap(Bundle.module.url(
      forResource: name, withExtension: "der", subdirectory: "fixtures"
    )))
  }

  func endpoint(_ data: Data, address: String = "192.168.1.2") throws -> SetupEndpoint {
    try SetupEndpoint(address: address, port: 23456,
      fingerprint: SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
      expiresAt: now.addingTimeInterval(300), now: now)
  }

  func trust(_ data: Data) throws -> SecTrust {
    let certificate = try XCTUnwrap(SecCertificateCreateWithData(nil, data as CFData))
    var trust: SecTrust?
    XCTAssertEqual(SecTrustCreateWithCertificates(certificate,
      SecPolicyCreateSSL(true, "192.168.1.2" as CFString), &trust), errSecSuccess)
    return try XCTUnwrap(trust)
  }

  func testExactPinIPAndCertificateDates() throws {
    let valid = try fixture("valid")
    let target = try endpoint(valid)
    XCTAssertTrue(verifySetupCertificate(try trust(valid), endpoint: target, now: now))
    XCTAssertFalse(verifySetupCertificate(try trust(valid), endpoint: target,
      now: now.addingTimeInterval(301)))
    XCTAssertFalse(verifySetupCertificate(try trust(valid), endpoint: target,
      now: now.addingTimeInterval(-10)))
    let wrongIP = try fixture("wrong-ip")
    XCTAssertFalse(verifySetupCertificate(try trust(wrongIP),
      endpoint: try endpoint(wrongIP), now: now))
    XCTAssertFalse(verifySetupCertificate(try trust(wrongIP), endpoint: target, now: now))
  }

  func testNoDNSPublicLoopbackLinkLocalOrURLInjection() throws {
    let data = try fixture("valid")
    for address in ["localhost", "127.0.0.1", "169.254.1.2", "8.8.8.8", "::1",
      "192.168.001.2", "192.168.1.2/path", "192.168.1.2@evil.com", "192.168.1.255"] {
      XCTAssertThrowsError(try endpoint(data, address: address), address)
    }
    for address in ["10.1.2.3", "172.16.1.2", "192.168.1.2"] {
      XCTAssertNoThrow(try endpoint(data, address: address))
    }
  }

  func testEndpointLifetimeAndPortAreBounded() throws {
    let pin = String(repeating: "a", count: 64)
    for seconds in [-1.0, 0, 301, .infinity, .nan] {
      XCTAssertThrowsError(try SetupEndpoint(address: "192.168.1.2", port: 23456,
        fingerprint: pin, expiresAt: now.addingTimeInterval(seconds), now: now))
    }
    for port in [0, 443, 65536] {
      XCTAssertThrowsError(try SetupEndpoint(address: "192.168.1.2", port: port,
        fingerprint: pin, expiresAt: now.addingTimeInterval(60), now: now))
    }
  }

  func testRequestHasOnlyPurposePathsAndLocalToken() throws {
    let target = try endpoint(fixture("valid"))
    let request = try target.request(operation: "preview", body: "{\"key\":\"test\"}",
      token: String(repeating: "a", count: 43))
    XCTAssertEqual(request.url?.absoluteString, "https://192.168.1.2:23456/preview")
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
    XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
    XCTAssertNil(request.value(forHTTPHeaderField: "Origin"))
    for operation in ["../restart", "restart", "unlink", "https://evil.com", "preview?x=1"] {
      XCTAssertThrowsError(try target.request(operation: operation, body: "{}", token: nil))
    }
    XCTAssertThrowsError(try target.request(operation: "authorize", body: "[]", token: nil))
    XCTAssertThrowsError(try target.request(operation: "credentials",
      body: String(repeating: "a", count: 8193), token: nil))
    XCTAssertThrowsError(try target.request(operation: "preview", body: "{}", token: "Bearer bad"))
  }

  func testSessionConfigurationDoesNotPersistCookiesOrCache() {
    let configuration = PinnedSetupTransport.configuration()
    XCTAssertNil(configuration.httpCookieStorage)
    XCTAssertNil(configuration.urlCache)
    XCTAssertFalse(configuration.httpShouldSetCookies)
    XCTAssertNil(configuration.urlCredentialStorage)
  }
}
