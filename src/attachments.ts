// メールの部品から添付を選び、フォルダに保存する
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";

export const FOLDER = "mail-attachments";

export interface MessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: MessagePart[];
}

/** ファイル名の付いた部品。中のメール（message/rfc822）の添付も含む */
export function attachmentsIn(part: MessagePart | undefined): MessagePart[] {
  if (!part) return [];
  return [...(part.filename ? [part] : []), ...(part.parts ?? []).flatMap(attachmentsIn)];
}

/** 差出人が決めた名前なので、フォルダの区切り・制御文字・隠しファイルになる先頭の点を除く */
export function safeName(name: string): string {
  const clean = name
    .normalize("NFC")
    .replace(/[/\\:\p{Cc}\p{Cf}]/gu, "_")
    .replace(/^[.\s]+/, "")
    .trim();
  if (!clean) return "attachment";
  // ファイル名の上限は 255 バイト。前に付ける日付などの分を残す
  const ext = extname(clean).slice(0, 20);
  let stem = ext ? clean.slice(0, -extname(clean).length) : clean;
  while (Buffer.byteLength(stem + ext) > 180) stem = [...stem].slice(0, -1).join("");
  return stem + ext;
}

/** 作業フォルダのない Bot 用。karakuri が後から自動で作るものと同じ場所にする（tools-command の workDirName と同じ決まり） */
export function defaultWorkDir(agentId: string, home = homedir()): string {
  const safe = agentId.replace(/[^A-Za-z0-9_-]/g, "_");
  return join(home, "karakuri-work", safe === agentId ? safe : `${safe}_${createHash("sha256").update(agentId).digest("hex").slice(0, 8)}`);
}

/** Bot は作業フォルダにリンクを作れる。ここは囲いの外で動くので、リンクをたどって外に書かないようにする */
export async function attachmentDir(workDir: string): Promise<string> {
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const dir = join(await realpath(workDir), FOLDER);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await realpath(dir)) !== dir) throw new Error(`${FOLDER} がリンクになっているため、保存できません`);
  return dir;
}

/** 上書きしない。同じ中身がすでにあれば、それを使う */
export async function saveFile(dir: string, name: string, data: Uint8Array): Promise<string> {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i <= 100; i++) {
    const path = join(dir, i === 1 ? name : `${stem} (${i})${ext}`);
    try {
      await writeFile(path, data, { flag: "wx", mode: 0o600 });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const old = await readFile(path).catch(() => undefined);
      if (old?.equals(data)) return path;
    }
  }
  throw new Error("同じ名前のファイルが多すぎます");
}
