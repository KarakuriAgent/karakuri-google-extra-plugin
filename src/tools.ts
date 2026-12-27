// Bot が使う道具
import type { ToolDefinition, ToolDriver, ToolResult } from "@karakuri/plugin-sdk";
import { attachmentDir, attachmentsIn, defaultWorkDir, FOLDER, type MessagePart, safeName, saveFile } from "./attachments.js";
import { emailOf, type GoogleLogin, TOKEN_SECRET } from "./google.js";

const SAVE: ToolDefinition = {
  name: "save_attachments",
  label: "添付を保存",
  description:
    `受信メールの添付ファイルを、自分の作業フォルダの ${FOLDER} に保存してパスを返す。message_id は、同じメールアドレスの Gmail の道具（search_threads・get_message など。道具の名前の前半は違っていてよい）で得たメールの id（スレッドの id ではない）。一部だけでよいときは part_ids に、get_message の attachments にある partId を渡す。`,
  defaultAction: "allow",
  inputSchema: {
    type: "object",
    properties: {
      message_id: { type: "string", description: "メールの id" },
      part_ids: { type: "array", items: { type: "string" }, description: "保存する添付の partId。省略するとすべて" },
    },
    required: ["message_id"],
  },
};

export interface Deps {
  google: GoogleLogin;
  /** 作業フォルダのない Bot の保存先 */
  fallbackDir?(agentId: string): string;
  invalid(message: string): Error;
  externalText(body: string): string;
}

export function createToolDriver(d: Deps): ToolDriver {
  return {
    kind: "google-extra:gmail",
    label: "Gmail の補助",
    description: "受信メールの添付ファイルを保存します。Gmail のアカウントごとに登録し、ログインしてください",
    multiple: true,
    fields: [{ name: "email", label: "Gmail のメールアドレス", type: "text", required: true, hint: "このアカウントでログインします。読み取りの権限だけを使います" }],
    parseConfig(raw) {
      const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw d.invalid("Gmail のメールアドレスを入れてください");
      return { email };
    },
    internalSecrets: [TOKEN_SECRET],
    login: d.google.login,
    needsAgent: true,
    timeoutMs: 180_000,

    async discover(p, signal) {
      await d.google.get(p, "/profile", signal);
      // 提供元の名前は Bot に見えない。どのアカウント用かが分からないと、別の道具の名前から推測して間違える
      return [{ ...SAVE, description: `${emailOf(p)} に届いたメール用。${SAVE.description}` }];
    },

    async execute(p, tool, raw, ctx): Promise<ToolResult> {
      if (tool !== SAVE.name) throw d.invalid(`知らない道具です: ${tool}`);
      const a = (raw && typeof raw === "object" ? raw : {}) as { message_id?: unknown; part_ids?: unknown };
      if (typeof a.message_id !== "string" || !/^[\w-]+$/.test(a.message_id)) throw d.invalid("message_id にメールの id を入れてください");
      const want = a.part_ids;
      if (want !== undefined && !(Array.isArray(want) && want.every((x) => typeof x === "string"))) throw d.invalid("part_ids は partId の配列にしてください");
      const m = await d.google.get<{ internalDate?: string; payload?: MessagePart }>(p, `/messages/${a.message_id}?format=full`, ctx.signal);
      const all = attachmentsIn(m.payload);
      const parts = want?.length ? all.filter((x) => want.includes(x.partId ?? "")) : all;
      const missing = (want ?? []).filter((id) => !all.some((x) => x.partId === id));
      const date = new Date(Number(m.internalDate ?? 0) + 9 * 3_600_000).toISOString().slice(0, 10); // 日本時間

      const dir = parts.length ? await attachmentDir(ctx.workDir ?? (d.fallbackDir ?? defaultWorkDir)(ctx.agentId)) : "";
      const files: Record<string, unknown>[] = [];
      for (const part of parts) {
        const info = { partId: part.partId, filename: part.filename, mimeType: part.mimeType };
        try {
          // 添付の ID は変わることがあるので、いま読んだものを使う
          const body = part.body?.attachmentId
            ? await d.google.get<{ data?: string }>(p, `/messages/${a.message_id}/attachments/${encodeURIComponent(part.body.attachmentId)}`, ctx.signal)
            : part.body;
          if (!body?.data) throw new Error("中身が空です");
          const data = Buffer.from(body.data, "base64url");
          files.push({ ...info, size: data.byteLength, path: await saveFile(dir, `${date}_${a.message_id}_${safeName(part.filename!)}`, data) });
        } catch (e) {
          if (ctx.signal?.aborted) throw e;
          files.push({ ...info, error: (e as Error).message });
        }
      }
      const failed = files.filter((f) => f.error).length;
      const head = all.length ? `${files.length - failed} 件を保存しました${failed ? `（失敗 ${failed} 件）` : ""}` : "このメールに添付はありません";
      const body = JSON.stringify({ account: emailOf(p), files, ...(missing.length ? { missingPartIds: missing } : {}) }, null, 1);
      return { content: [{ type: "text", text: `${head}\n${d.externalText(body)}` }], ...(failed || missing.length ? { isError: true } : {}) };
    },
  };
}
