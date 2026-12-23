import { join } from "node:path";

import { getStore } from "../ai/session-store.ts";
import { env } from "../config/env.ts";
import { telegramTransport } from "../telegram/transport.ts";
import { DeliveryHub } from "./delivery-hub.ts";
import { MediaStore } from "./media-store.ts";
import { Timeline } from "./timeline.ts";

export interface Channels {
  media: MediaStore;
  timeline: Timeline;
  hub: DeliveryHub;
}

let channels: Channels | undefined;

/** The owner's delivery channels, shared by the service and every CLI helper through rachel.db. */
export function getChannels(): Channels {
  if (channels) return channels;
  const { db } = getStore();
  const ownerId = String(env.OWNER_TELEGRAM_USER_ID);
  const media = new MediaStore({
    db,
    ownerId,
    dir: join(env.SHARED_FOLDER_PATH, "native-files"),
    stableDirs: [join(env.SHARED_FOLDER_PATH, "telegram-files")],
  });
  const timeline = new Timeline(db, media, ownerId);
  const hub = new DeliveryHub({
    ownerChat: env.OWNER_TELEGRAM_USER_ID,
    timeline,
    media,
    telegram: telegramTransport,
    nativeEnabled: env.NATIVE_API_ENABLED,
  });
  channels = { media, timeline, hub };
  return channels;
}
