import CryptoKit
import Foundation
import Security

enum SetupTransportError: String, Error {
  case invalidEndpoint = "invalid_endpoint"
  case invalidRequest = "invalid_request"
  case expired = "setup_expired"
  case busy = "setup_busy"
  case unavailable = "local_connection_unavailable"
  case invalidResponse = "invalid_response"
}

struct SetupEndpoint {
  let address: String
  let port: Int
  let fingerprint: String
  let expiresAt: Date

  init(address: String, port: Int, fingerprint: String, expiresAt: Date, now: Date = Date()) throws {
    let parts = address.split(separator: ".", omittingEmptySubsequences: false)
    let bytes = parts.compactMap { UInt8($0) }
    let remaining = expiresAt.timeIntervalSince(now)
    guard parts.count == 4, bytes.count == 4,
      zip(parts, bytes).allSatisfy({ String($0.1) == $0.0 }),
      bytes[3] != 0, bytes[3] != 255,
      bytes[0] == 10 || (bytes[0] == 172 && (16...31).contains(bytes[1]))
        || (bytes[0] == 192 && bytes[1] == 168),
      (1024...65535).contains(port),
      fingerprint.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
      remaining.isFinite, remaining > 0, remaining <= 300 else {
      throw SetupTransportError.invalidEndpoint
    }
    self.address = address
    self.port = port
    self.fingerprint = fingerprint
    self.expiresAt = expiresAt
  }

  func request(operation: String, body: String, token: String?) throws -> URLRequest {
    let paths: Set<String> = ["authorize", "cameras", "scan", "credentials", "preview", "prepare", "close"]
    let data = Data(body.utf8)
    guard paths.contains(operation), data.count <= 8192,
      (try? JSONSerialization.jsonObject(with: data)) is [String: Any],
      token == nil || token?.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil,
      let url = URL(string: "https://\(address):\(port)/\(operation)") else {
      throw SetupTransportError.invalidRequest
    }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
    request.httpMethod = "POST"
    request.httpBody = data
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let token { request.setValue(token, forHTTPHeaderField: "X-ProcureMate-Setup") }
    return request
  }
}

// Explicit validity checks are necessary for a pinned self-signed leaf used as
// its own trust anchor. These platform APIs require iOS 18; older phones keep
// the existing facility-computer setup guidance.
@available(iOS 18.0, macOS 15.0, *)
func verifySetupCertificate(_ trust: SecTrust, endpoint: SetupEndpoint, now: Date = Date()) -> Bool {
  guard now < endpoint.expiresAt,
    let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
    let leaf = chain.first,
    let starts = SecCertificateCopyNotValidBeforeDate(leaf),
    let ends = SecCertificateCopyNotValidAfterDate(leaf),
    (starts as Date) <= now, now < (ends as Date),
    (ends as Date) <= endpoint.expiresAt.addingTimeInterval(1) else { return false }
  let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
    .map { String(format: "%02x", $0) }.joined()
  guard digest == endpoint.fingerprint else { return false }
  guard SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
    SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, endpoint.address as CFString)) == errSecSuccess,
    SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
    SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
    SecTrustSetVerifyDate(trust, now as CFDate) == errSecSuccess else { return false }
  return SecTrustEvaluateWithError(trust, nil)
}

struct SetupWireReply {
  let status: Int
  let contentType: String
  let body: String
}

protocol SetupConnection: AnyObject {
  func close()
  func send(operation: String, body: String, token: String?) async throws -> SetupWireReply
}

@available(iOS 18.0, macOS 15.0, *)
final class PinnedSetupTransport: NSObject, SetupConnection, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
  private let endpoint: SetupEndpoint
  private let deadline: TimeInterval
  private let lock = NSLock()
  private var closed = false
  private var inFlight = 0
  private var session: URLSession!
  private var expiryTask: DispatchWorkItem?

  static func configuration() -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.httpMaximumConnectionsPerHost = 2
    config.timeoutIntervalForRequest = 45
    config.timeoutIntervalForResource = 60
    config.tlsMinimumSupportedProtocolVersion = .TLSv12
    return config
  }

  init(endpoint: SetupEndpoint) {
    self.endpoint = endpoint
    self.deadline = ProcessInfo.processInfo.systemUptime + endpoint.expiresAt.timeIntervalSinceNow
    super.init()
    self.session = URLSession(configuration: Self.configuration(), delegate: self, delegateQueue: nil)
    let task = DispatchWorkItem { [weak self] in self?.close() }
    expiryTask = task
    DispatchQueue.global().asyncAfter(deadline: .now() + max(0, endpoint.expiresAt.timeIntervalSinceNow), execute: task)
  }

  func close() {
    lock.lock()
    closed = true
    lock.unlock()
    expiryTask?.cancel()
    session.invalidateAndCancel()
  }

  private func isActive() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return !closed && Date() < endpoint.expiresAt && ProcessInfo.processInfo.systemUptime < deadline
  }

  private func begin() throws {
    guard isActive() else { throw SetupTransportError.expired }
    lock.lock()
    defer { lock.unlock() }
    guard !closed else { throw SetupTransportError.expired }
    guard inFlight < 2 else { throw SetupTransportError.busy }
    inFlight += 1
  }

  private func finish() {
    lock.lock()
    inFlight -= 1
    lock.unlock()
  }

  func send(operation: String, body: String, token: String?) async throws -> SetupWireReply {
    let request = try endpoint.request(operation: operation, body: body, token: token)
    try begin()
    defer { finish() }
    do {
      // Async streaming uses the per-task delegate for authentication and redirects.
      let (bytes, response) = try await session.bytes(for: request, delegate: self)
      defer { bytes.task.cancel() }
      guard let response = response as? HTTPURLResponse,
        response.url == request.url, !(300...399).contains(response.statusCode),
        let mime = response.mimeType, ["image/jpeg", "application/json"].contains(mime),
        response.expectedContentLength <= 2 * 1024 * 1024 else {
        throw SetupTransportError.invalidResponse
      }
      var data = Data()
      for try await byte in bytes {
        guard data.count < 2 * 1024 * 1024 else { throw SetupTransportError.invalidResponse }
        if data.count % 4096 == 0 && !isActive() { throw SetupTransportError.expired }
        data.append(byte)
      }
      guard isActive() else { throw SetupTransportError.expired }
      let encoded: String
      if mime == "image/jpeg", operation == "preview", response.statusCode == 200 {
        encoded = data.base64EncodedString()
      } else if mime == "application/json", let text = String(data: data, encoding: .utf8) {
        encoded = text
      } else { throw SetupTransportError.invalidResponse }
      return SetupWireReply(status: response.statusCode, contentType: mime, body: encoded)
    } catch let error as SetupTransportError { throw error }
    catch { throw SetupTransportError.unavailable }
  }

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    let space = challenge.protectionSpace
    guard isActive(), space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      space.host == endpoint.address, space.port == endpoint.port,
      let trust = space.serverTrust, verifySetupCertificate(trust, endpoint: endpoint) else {
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    completionHandler(.useCredential, URLCredential(trust: trust))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    urlSession(session, didReceive: challenge, completionHandler: completionHandler)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
