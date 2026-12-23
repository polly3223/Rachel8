import { getStore } from "../src/ai/session-store.ts";
import { env } from "../src/config/env.ts";
import { DeviceAuth } from "../src/native/auth.ts";

const USAGE = "Usage: bun run pair [--list | --revoke <deviceId>]";

const auth = new DeviceAuth(getStore().db, String(env.OWNER_TELEGRAM_USER_ID));
const [action, deviceId] = process.argv.slice(2);
const formatTime = (at: number) => new Date(at).toLocaleString("en-GB");

switch (action) {
  case undefined: {
    const { code, expiresAt } = auth.createPairingCode();
    console.log(`Pairing code: ${code}`);
    console.log(`Valid once, until ${formatTime(expiresAt)}.`);
    console.log("Enter it in the app together with your server URL (https://...).");
    if (!env.NATIVE_API_ENABLED) {
      console.log("Note: set NATIVE_API_ENABLED=true and restart the service before pairing.");
    }
    break;
  }
  case "--list": {
    const devices = auth.listDevices();
    if (devices.length === 0) console.log("No paired devices.");
    for (const device of devices) {
      console.log(
        `${device.id}  ${device.name} (${device.platform}), last seen ${formatTime(device.lastSeenAt)}`,
      );
    }
    break;
  }
  case "--revoke":
    if (!deviceId) throw new Error(USAGE);
    if (!auth.revoke(deviceId)) throw new Error("No active device has that id.");
    console.log("Device revoked. Its live connection closes within a few seconds.");
    break;
  default:
    throw new Error(USAGE);
}
