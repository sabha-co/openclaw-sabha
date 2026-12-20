import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { describe, expect, it, vi } from "vitest";
import type { SabhaClient } from "../client/client.js";
import type { SabhaDraftFrame } from "../client/types.js";
import type { ResolvedSabhaAccount } from "../config/accounts.js";
import { createSabhaDraft } from "./draft-transport.js";
import { createSabhaReplyDelivery } from "./reply-delivery.js";

const account = { accountId: "default", allowPrivateNetwork: false } as ResolvedSabhaAccount;
const target = { channelId: 3, parentMessageId: 4214 };

function setup(options: { withDraft?: boolean; failSendAt?: number; idFor?: (name: string) => string } = {}) {
  const frames: SabhaDraftFrame[] = [];
  const posts: Array<{ channelId: number; text: string; options: unknown }> = [];
  let nextId = 900;
  let sends = 0;
  const client = {
    sendMessage: vi.fn(async (channelId: number, text: string, sendOptions: unknown) => {
      if (options.failSendAt === sends++) throw new Error("boom");
      posts.push({ channelId, text, options: sendOptions });
      return { id: nextId++, channelId: 221 };
    }),
    sendAttachment: vi.fn(async () => ({ id: nextId++, channelId: 221 })),
  } as unknown as SabhaClient;
  const runtime = {
    channel: { media: { readRemoteMediaBuffer: vi.fn(async () => ({ buffer: Buffer.from("png"), contentType: "image/png", fileName: "a.png" })) } },
  } as never;
  const draft = options.withDraft === false
    ? undefined
    : createSabhaDraft({ perform: (frame) => (frames.push(frame), true), target, newId: () => "draft-1" });
  const delivery = createSabhaReplyDelivery({
    client, runtime, account, target, ...(draft ? { draft } : {}), ...(options.idFor ? { idFor: options.idFor } : {}),
  });
  return { delivery, frames, posts, client };
}

describe("createSabhaReplyDelivery", () => {
  it("replaces the live draft with the final message", async () => {
    const { delivery, frames, posts } = setup();
    delivery.onPartialReply({ text: "Work" });
    const result = await delivery.deliver({ text: "Working on it." }, { kind: "final" });
    expect(posts).toEqual([{ channelId: 3, text: "Working on it.", options: { parentMessageId: 4214, clientMessageId: "draft-1" } }]);
    expect(result).toMatchObject({ visibleReplySent: true, messageIds: ["900"] });
    await delivery.finish();
    expect(frames.map((frame) => frame.kind)).not.toContain("end");
  });

  it("posts normally when the final carries media, and leaves the draft to the post that ends it", async () => {
    const { delivery, frames, posts, client } = setup();
    delivery.onPartialReply({ text: "Here" });
    await delivery.deliver({ text: "Here you go", mediaUrls: ["https://cdn.test/a.png"] }, { kind: "final" });
    await delivery.finish();
    expect(posts[0]!.options).toEqual({ parentMessageId: 4214 });
    expect(client.sendAttachment).toHaveBeenCalledOnce();
    expect(frames.map((frame) => frame.kind)).not.toContain("end");
  });

  it("sends no end after an error reply, which Sabha already ended the draft for", async () => {
    const { delivery, frames, posts } = setup();
    delivery.onPartialReply({ text: "Look" });
    await delivery.deliver({ text: "The AI service reported a billing problem.", isError: true }, { kind: "final" });
    await delivery.finish({ failed: true });
    expect(posts[0]!.options).toEqual({ parentMessageId: 4214 });
    expect(frames.map((frame) => frame.kind)).not.toContain("end");
  });

  it("shows a starting tool as the draft's status line, opening the shell for it", async () => {
    const { delivery, frames } = setup();
    expect(delivery.onToolStart({ name: "web_search", args: { query: "rails 8.2" } })).toBe(true);
    expect(frames).toEqual([
      { kind: "start", draft_id: "draft-1", channel_id: 3, parent_message_id: 4214 },
      { kind: "activity", draft_id: "draft-1", channel_id: 3, parent_message_id: 4214, title: 'Web Search: for "rails 8.2"', seq: 1 },
    ]);
  });

  it("shows no status line without a draft", () => {
    const { delivery } = setup({ withDraft: false });
    expect(delivery.onToolStart({ name: "web_search" })).toBe(false);
  });

  it("ends the draft when the turn produced nothing or failed", async () => {
    for (const failed of [false, true]) {
      const { delivery, frames } = setup();
      delivery.onPartialReply({ text: "Thinking" });
      await delivery.finish({ failed });
      expect(frames.at(-1)?.kind).toBe("end");
    }
  });

  it("posts without a draft id when previews are off", async () => {
    const { delivery, posts } = setup({ withDraft: false });
    await delivery.deliver({ text: "Hi" }, { kind: "final" });
    expect(posts[0]!.options).toEqual({ parentMessageId: 4214 });
  });

  it("names each post by its place in the turn, so a turn run again lands on what it posted", async () => {
    const { delivery, posts, client } = setup({ withDraft: false, idFor: (name) => `id:${name}` });
    await delivery.deliver({ text: "Looking" }, { kind: "block" });
    await delivery.deliver({ text: "Here you go", mediaUrls: ["https://cdn.test/a.png"] }, { kind: "final" });
    expect(posts.map((post) => post.options)).toEqual([
      { parentMessageId: 4214, clientMessageId: "id:post:0:0" },
      { parentMessageId: 4214, clientMessageId: "id:post:1:0" },
    ]);
    expect(client.sendAttachment).toHaveBeenCalledWith(3, expect.anything(), "a.png", { parentMessageId: 4214, clientMessageId: "id:post:1:media:0" });
  });

  it("reposts a failed final with the draft's id, so a saved one isn't doubled, and leaves the draft to it", async () => {
    const { delivery, frames, posts } = setup({ failSendAt: 0 });
    delivery.onPartialReply({ text: "Work" });
    await delivery.deliver({ text: "Working on it." }, { kind: "final" });
    await delivery.finish();
    expect(posts).toEqual([{ channelId: 3, text: "Working on it.", options: { parentMessageId: 4214, clientMessageId: "draft-1" } }]);
    expect(frames.map((frame) => frame.kind)).not.toContain("end");
  });

  it("does not repost a final whose first chunk already landed", async () => {
    const { delivery, posts } = setup({ failSendAt: 1 });
    delivery.onPartialReply({ text: "x" });
    const long = `${"a".repeat(11_000)}\n\n${"b".repeat(11_000)}`;
    await expect(delivery.deliver({ text: long }, { kind: "final" })).rejects.toThrow();
    expect(posts).toHaveLength(1);
  });

  it("reports only the chunks that landed when a later chunk fails", async () => {
    const { delivery } = setup({ withDraft: false, failSendAt: 1 });
    const first = "a".repeat(11_000);
    const error = await delivery.deliver({ text: `${first}\n\n${"b".repeat(11_000)}` }, { kind: "final" }).catch((caught: unknown) => caught);
    expect(isChannelPartialDeliveryError(error)).toBe(true);
    const result = (error as { deliveryResult: { content: string; messageIds: string[] } }).deliveryResult;
    expect(result.messageIds).toEqual(["900"]);
    expect(result.content).toBe(first);
  });

  it("skips reasoning payloads", async () => {
    const { delivery, posts } = setup();
    await expect(delivery.deliver({ text: "hmm", isReasoning: true }, { kind: "block" })).resolves.toMatchObject({ visibleReplySent: false });
    expect(posts).toEqual([]);
  });
});
