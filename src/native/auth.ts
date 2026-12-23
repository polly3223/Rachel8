import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomInt } from "node:crypto";

import { ApiError } from "./errors.ts";

export const PAIRING_CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
export const REFRESH_TOKEN_TTL_MS = 180 * 24 * 60 * 60_000;

// Crockford-style alphabet: no characters that are easy to misread while typing.
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 10;
const CODE_NOISE_RE = /[^A-Z0-9]/g;
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES = 10;
const LAST_SEEN_RESOLUTION_MS = 60_000;

interface DeviceRow {
  id: string;
  owner_id: string;
  name: string;
  platform: string;
  access_expires_at: number;
  refresh_hash: string;
  refresh_expires_at: number;
  rotation_confirmed: number;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
}

export interface DeviceSummary {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface TokenGrant {
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  refreshTokenExpiresAt: number;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const normalizeCode = (code: string) => code.toUpperCase().replace(CODE_NOISE_RE, "");

/** Device-bound opaque tokens. Only hashes are stored, so a leaked database cannot be replayed. */
export class DeviceAuth {
  private readonly db: Database;
  private readonly ownerId: string;
  private readonly now: () => number;
  private failures: number[] = [];

  constructor(db: Database, ownerId: string, now: () => number = Date.now) {
    this.db = db;
    this.ownerId = ownerId;
    this.now = now;
  }

  createPairingCode(ttlMs = PAIRING_CODE_TTL_MS): { code: string; expiresAt: number } {
    const raw = Array.from(
      { length: CODE_LENGTH },
      () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)] ?? "",
    ).join("");
    const createdAt = this.now();
    const expiresAt = createdAt + ttlMs;
    this.db.run("DELETE FROM native_pairing_codes WHERE expires_at<=?", [createdAt]);
    this.db.run(
      "INSERT INTO native_pairing_codes(code_hash,owner_id,created_at,expires_at) VALUES(?,?,?,?)",
      [digest(raw), this.ownerId, createdAt, expiresAt],
    );
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt };
  }

  private assertNotRateLimited(): void {
    const since = this.now() - FAILURE_WINDOW_MS;
    this.failures = this.failures.filter((at) => at > since);
    if (this.failures.length >= MAX_FAILURES) {
      throw new ApiError("rate_limited", "Too many attempts. Wait a minute and try again.");
    }
  }

  private reject(message: string): never {
    this.failures.push(this.now());
    throw new ApiError("unauthorized", message);
  }

  private mintTokens() {
    const issuedAt = this.now();
    return {
      accessToken: `rna_${randomBytes(32).toString("base64url")}`,
      refreshToken: `rnr_${randomBytes(32).toString("base64url")}`,
      accessTokenExpiresAt: issuedAt + ACCESS_TOKEN_TTL_MS,
      refreshTokenExpiresAt: issuedAt + REFRESH_TOKEN_TTL_MS,
    };
  }

  pair(code: string, device: { name: string; platform: string }): TokenGrant {
    this.assertNotRateLimited();
    // Deleting the row is the one-time claim: two racing requests cannot both succeed.
    const claimed = this.db
      .query(
        "DELETE FROM native_pairing_codes WHERE code_hash=? AND expires_at>? RETURNING owner_id",
      )
      .get(digest(normalizeCode(code)), this.now()) as { owner_id: string } | null;
    if (!claimed) this.reject("Pairing code is invalid or expired.");
    const deviceId = crypto.randomUUID();
    const tokens = this.mintTokens();
    this.db.run(
      `INSERT INTO native_devices(id,owner_id,name,platform,access_hash,access_expires_at,refresh_hash,
        refresh_expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        deviceId,
        claimed.owner_id,
        device.name,
        device.platform,
        digest(tokens.accessToken),
        tokens.accessTokenExpiresAt,
        digest(tokens.refreshToken),
        tokens.refreshTokenExpiresAt,
        this.now(),
        this.now(),
      ],
    );
    return { deviceId, ...tokens };
  }

  /**
   * Rotates the refresh token. The previous one stays usable only until the new pair is first used,
   * so a lost response cannot lock a device out, while a replayed token revokes the device.
   */
  refresh(refreshToken: string): TokenGrant {
    this.assertNotRateLimited();
    const hash = digest(refreshToken);
    return (
      this.db
        .transaction(() => {
          const device = this.db
            .query(
              "SELECT * FROM native_devices WHERE (refresh_hash=? OR previous_refresh_hash=?) AND revoked_at IS NULL",
            )
            .get(hash, hash) as DeviceRow | null;
          if (!device || device.refresh_expires_at <= this.now()) return null;
          if (device.refresh_hash !== hash && device.rotation_confirmed) {
            this.revoke(device.id);
            return null;
          }
          const tokens = this.mintTokens();
          this.db.run(
            `UPDATE native_devices SET access_hash=?,access_expires_at=?,refresh_hash=?,
            refresh_expires_at=?,previous_refresh_hash=?,rotation_confirmed=0,last_seen_at=? WHERE id=?`,
            [
              digest(tokens.accessToken),
              tokens.accessTokenExpiresAt,
              digest(tokens.refreshToken),
              tokens.refreshTokenExpiresAt,
              hash,
              this.now(),
              device.id,
            ],
          );
          return { deviceId: device.id, ...tokens };
        })
        .immediate() ?? this.reject("Session expired. Pair this device again.")
    );
  }

  authenticate(req: Request): DeviceSummary {
    const token = BEARER_RE.exec(req.headers.get("authorization") ?? "")?.[1];
    const device = token
      ? (this.db
          .query(
            "SELECT * FROM native_devices WHERE access_hash=? AND owner_id=? AND revoked_at IS NULL",
          )
          .get(digest(token), this.ownerId) as DeviceRow | null)
      : null;
    if (!device || device.access_expires_at <= this.now()) {
      throw new ApiError("unauthorized", "Sign in again to continue.");
    }
    if (!device.rotation_confirmed || this.now() - device.last_seen_at > LAST_SEEN_RESOLUTION_MS) {
      this.db.run("UPDATE native_devices SET rotation_confirmed=1,last_seen_at=? WHERE id=?", [
        this.now(),
        device.id,
      ]);
    }
    return this.summary(device);
  }

  private summary(row: DeviceRow): DeviceSummary {
    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  isActive(deviceId: string): boolean {
    return Boolean(
      this.db.query("SELECT 1 FROM native_devices WHERE id=? AND revoked_at IS NULL").get(deviceId),
    );
  }

  listDevices(): DeviceSummary[] {
    const rows = this.db
      .query(
        "SELECT * FROM native_devices WHERE owner_id=? AND revoked_at IS NULL ORDER BY last_seen_at DESC",
      )
      .all(this.ownerId) as DeviceRow[];
    return rows.map((row) => this.summary(row));
  }

  revoke(deviceId: string): boolean {
    return (
      this.db.run(
        "UPDATE native_devices SET revoked_at=? WHERE id=? AND owner_id=? AND revoked_at IS NULL",
        [this.now(), deviceId, this.ownerId],
      ).changes > 0
    );
  }
}
