import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_AUTH_AGE_SECONDS = 86_400;
const HEX64_RE = /^[a-f0-9]{64}$/i;

export interface InitDataCheck {
  ok: boolean;
  reason?: string;
}

function verifyInitDataSignature(params: URLSearchParams, hash: string, botToken: string): boolean {
  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push(`${key}=${value}`);
  }
  pairs.sort();

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHex = createHmac("sha256", secretKey).update(pairs.join("\n")).digest("hex");

  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(hash, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  ownerId: number | string,
  nowSec = Math.floor(Date.now() / 1000),
): InitDataCheck {
  if (!initData) return { ok: false, reason: "Missing Telegram initData" };
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!(hash && HEX64_RE.test(hash))) return { ok: false, reason: "Invalid hash" };

  const authDate = Number(params.get("auth_date") || "0");
  if (
    !Number.isFinite(authDate) ||
    authDate <= 0 ||
    Math.abs(nowSec - authDate) > MAX_AUTH_AGE_SECONDS
  ) {
    return { ok: false, reason: "Session expired" };
  }

  if (!verifyInitDataSignature(params, hash, botToken)) {
    return { ok: false, reason: "Signature mismatch" };
  }

  try {
    const rawUser = params.get("user");
    if (!rawUser) return { ok: false, reason: "Missing user" };
    const user = JSON.parse(rawUser) as { id?: number | string };
    if (String(user.id ?? "") !== String(ownerId)) {
      return { ok: false, reason: "Forbidden user" };
    }
  } catch {
    return { ok: false, reason: "Invalid user JSON" };
  }

  return { ok: true };
}
