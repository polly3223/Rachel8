import type { Message } from "grammy/types";

const DOC_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const DOC_AUDIO_RE = /\.(ogg|opus|mp3|m4a|wav|aac|flac)$/i;
const AUDIO_MIME_RE = /^audio\//i;
const DOC_VIDEO_RE = /\.(mp4|mov|webm|m4v)$/i;
const VIDEO_MIME_RE = /^video\//i;

export interface ExtractedMedia {
  media: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    duration?: number;
    file_size?: number;
  };
  name: string;
  image: boolean;
  audio: boolean;
  video: boolean;
  stickerNote?: string;
}

/** The same routing rules apply to a file whether it arrived from Telegram or the native app. */
export function classifyFile(name: string, mime: string) {
  return {
    image: DOC_IMAGE_RE.test(name),
    audio: DOC_AUDIO_RE.test(name) || AUDIO_MIME_RE.test(mime),
    video: DOC_VIDEO_RE.test(name) || VIDEO_MIME_RE.test(mime),
  };
}

export function messageText(message: Message): string {
  return (
    message.text ??
    message.caption ??
    (message.rich_message ? JSON.stringify(message.rich_message) : "")
  );
}

function extractPhotoOrDocument(message: Message): ExtractedMedia | null {
  if (message.photo) {
    const largest = message.photo.at(-1);
    return largest
      ? { media: largest, name: "photo.jpg", image: true, audio: false, video: false }
      : null;
  }
  if (!message.document) return null;
  const media = message.document;
  const name = media.file_name ?? "file";
  return { media, name, ...classifyFile(name, media.mime_type ?? "") };
}

function extractStickerMedia(message: Message): ExtractedMedia | null {
  if (!message.sticker) return null;
  const name = message.sticker.is_animated
    ? "sticker.tgs"
    : message.sticker.is_video
      ? "sticker.webm"
      : "sticker.webp";
  return {
    media: message.sticker,
    name,
    image: name.endsWith("webp"),
    audio: false,
    video: false,
    stickerNote: `Sticker: ${message.sticker.emoji ?? ""}`,
  };
}

export function extractMessageMedia(message: Message): ExtractedMedia | null {
  const photoOrDoc = extractPhotoOrDocument(message);
  if (photoOrDoc) return photoOrDoc;
  if (message.voice) {
    return { media: message.voice, name: "voice.ogg", image: false, audio: true, video: false };
  }
  if (message.audio) {
    return {
      media: message.audio,
      name: message.audio.file_name ?? "audio.mp3",
      image: false,
      audio: true,
      video: false,
    };
  }
  const video = message.video ?? message.video_note ?? message.animation;
  if (video) {
    const fallbackName = message.video_note
      ? "video-note.mp4"
      : message.animation
        ? "animation.mp4"
        : "video.mp4";
    return {
      media: video,
      name: ("file_name" in video ? video.file_name : undefined) ?? fallbackName,
      image: false,
      audio: false,
      video: true,
    };
  }
  return extractStickerMedia(message);
}
