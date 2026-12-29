import ExpoModulesCore
import Foundation
import UIKit

public final class PhoneCameraSetupModule: Module {
  private let lock = NSLock()
  private var connection: SetupConnection?
  private var handle: String?
  private var foreground = true
  private var inactiveObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("PhoneCameraSetup")

    Function("isAvailable") {
      if #available(iOS 18.0, *) { return true }
      return false
    }

    OnCreate {
      inactiveObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil
      ) { [weak self] _ in self?.background() }
    }

    OnAppBecomesActive { lock.lock(); foreground = true; lock.unlock() }

    AsyncFunction("open") { (id: String, address: String, port: Int, pin: String, expires: Double) -> Bool in
      guard #available(iOS 18.0, *), UUID(uuidString: id) != nil else { return false }
      do {
        let target = try SetupEndpoint(address: address, port: port, fingerprint: pin,
          expiresAt: Date(timeIntervalSince1970: expires / 1000))
        let next = PinnedSetupTransport(endpoint: target)
        lock.lock()
        guard foreground else { lock.unlock(); next.close(); return false }
        let previous = connection
        connection = next
        handle = id
        lock.unlock()
        previous?.close()
        return true
      } catch { return false }
    }

    AsyncFunction("request") { (id: String, operation: String, body: String, token: String?) async -> [String: Any] in
      guard let current = self.current(id) else { return ["error": "setup_expired"] }
      do {
        let response = try await current.send(operation: operation, body: body, token: token)
        return ["status": response.status, "contentType": response.contentType, "body": response.body]
      } catch let error as SetupTransportError {
        return ["error": error.rawValue]
      } catch { return ["error": "local_connection_unavailable"] }
    }

    AsyncFunction("close") { (id: String) in
      lock.lock()
      let current = handle == id ? connection : nil
      if handle == id { connection = nil; handle = nil }
      lock.unlock()
      current?.close()
    }

    OnDestroy {
      if let inactiveObserver { NotificationCenter.default.removeObserver(inactiveObserver) }
      closeAll()
    }
  }

  private func current(_ id: String) -> SetupConnection? {
    lock.lock()
    defer { lock.unlock() }
    return handle == id ? connection : nil
  }

  private func closeAll() {
    lock.lock()
    let current = connection
    connection = nil
    handle = nil
    lock.unlock()
    current?.close()
  }

  private func background() {
    lock.lock()
    foreground = false
    lock.unlock()
    closeAll()
  }
}
