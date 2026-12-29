import Foundation

struct HandshakeFixture: Decodable {
  let address: String
  let port: Int
  let fingerprint: String
  let expiresAt: Double
  let wrongSANPort: Int
  let wrongSANFingerprint: String
}

@main
struct HandshakeAcceptance {
  static func main() async throws {
    guard #available(macOS 15.0, *) else { fatalError("macOS 15 required") }
    let fixture = try JSONDecoder().decode(HandshakeFixture.self,
      from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
    func connection(port: Int, fingerprint: String) throws -> PinnedSetupTransport {
      PinnedSetupTransport(endpoint: try SetupEndpoint(address: fixture.address, port: port,
        fingerprint: fingerprint, expiresAt: Date(timeIntervalSince1970: fixture.expiresAt)))
    }
    let good = try connection(port: fixture.port, fingerprint: fixture.fingerprint)
    defer { good.close() }
    let response = try await good.send(operation: "cameras", body: "{}", token: nil)
    guard response.status == 200, response.contentType == "application/json",
      response.body == "{\"ok\":true,\"synthetic\":true}" else {
      fatalError("valid pinned handshake failed")
    }
    print("PASS real URLSession handshake with Python runtime certificate")
    do {
      _ = try await good.send(operation: "scan", body: "{}", token: nil)
      fatalError("redirect accepted")
    } catch SetupTransportError.invalidResponse {
      print("PASS redirect refused")
    }
    let wrongPin = try connection(port: fixture.port, fingerprint: String(repeating: "0", count: 64))
    defer { wrongPin.close() }
    do {
      _ = try await wrongPin.send(operation: "cameras", body: "{}", token: nil)
      fatalError("wrong certificate pin accepted")
    } catch SetupTransportError.unavailable {
      print("PASS wrong certificate pin refused")
    }
    let wrongSAN = try connection(port: fixture.wrongSANPort, fingerprint: fixture.wrongSANFingerprint)
    defer { wrongSAN.close() }
    do {
      _ = try await wrongSAN.send(operation: "cameras", body: "{}", token: nil)
      fatalError("wrong certificate IP SAN accepted")
    } catch SetupTransportError.unavailable {
      print("PASS wrong IP SAN refused despite matching certificate pin")
    }
  }
}
