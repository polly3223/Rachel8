import Foundation
#if canImport(Security)
import Security
#endif

/// Everything needed to talk to one paired server. The whole value is stored as a single secret.
public struct DeviceCredentials: Codable, Hashable, Sendable {
    public var serverURL: URL
    public var deviceId: String
    public var deviceName: String
    public var accessToken: String
    public var refreshToken: String
    public var accessTokenExpiresAt: Int
    public var refreshTokenExpiresAt: Int

    mutating func adopt(_ grant: TokenGrant) {
        deviceId = grant.deviceId
        accessToken = grant.accessToken
        refreshToken = grant.refreshToken
        accessTokenExpiresAt = grant.accessTokenExpiresAt
        refreshTokenExpiresAt = grant.refreshTokenExpiresAt
    }
}

public protocol CredentialStoring: Sendable {
    func load() throws -> DeviceCredentials?
    func save(_ credentials: DeviceCredentials) throws
    func clear() throws
}

/// Volatile storage for tests and previews.
public final class MemoryCredentialStore: CredentialStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var value: DeviceCredentials?

    public init(_ value: DeviceCredentials? = nil) { self.value = value }
    public func load() -> DeviceCredentials? { lock.withLock { value } }
    public func save(_ credentials: DeviceCredentials) { lock.withLock { value = credentials } }
    public func clear() { lock.withLock { value = nil } }
}

#if canImport(Security)
public struct KeychainError: LocalizedError {
    let status: OSStatus
    public var errorDescription: String? {
        let detail = SecCopyErrorMessageString(status, nil) as String?
        return "Keychain: \(detail ?? "error \(status)")"
    }
}

public struct KeychainCredentialStore: CredentialStoring {
    private let service: String
    private let account = "paired-device"

    public init(service: String = "io.rachel.macos") { self.service = service }

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    public func load() throws -> DeviceCredentials? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw KeychainError(status: status)
        }
        return try JSONDecoder().decode(DeviceCredentials.self, from: data)
    }

    public func save(_ credentials: DeviceCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let update = [kSecValueData as String: data] as CFDictionary
        var status = SecItemUpdate(query as CFDictionary, update)
        if status == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            // Readable after the first unlock so background sync survives a locked screen; never synced.
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError(status: status)
        }
    }
}
#endif
