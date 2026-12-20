import { createHmac } from "node:crypto";

/**
 * A client_message_id that is the same every time for the same key, and unique to the app.
 * The host's ingress queue runs a turn again when the gateway died during it, so a reply keyed
 * on its event lands on the post it already made instead of posting twice. Sabha's
 * client_message_id is unique across the workspace and another app's id is refused, so it is
 * keyed with the app's own key: two apps answering one message never collide.
 */
export function stableId(secret: string, key: string): string {
  const bytes = createHmac("sha256", secret).update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80; // version 8: a custom UUID
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 9562 variant
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
