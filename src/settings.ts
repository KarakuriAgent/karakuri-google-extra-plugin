import { isAbsolute, normalize } from "node:path";
import type { PluginSettingField } from "@karakuri/plugin-sdk";

export const SETTING_FIELDS: PluginSettingField[] = [
  { name: "client_id", label: "Google のクライアント ID", type: "text", required: true, hint: "公式の Gmail MCP に使っているものと同じでかまいません。そのプロジェクトで Gmail API を有効にしてください" },
  { name: "client_secret", label: "クライアント シークレット", type: "secret", required: true },
  { name: "save_dir", label: "添付の保存先フォルダ", type: "text", required: true, hint: "/ で始まるパス。なければ作ります。Bot はここ以外には保存できません" },
];

export function parseSettings(raw: Record<string, unknown>, invalid: (m: string) => Error): Record<string, unknown> {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const id = str(raw.client_id);
  const dir = str(raw.save_dir);
  if (dir && (!isAbsolute(dir) || normalize(dir) === "/")) throw invalid("添付の保存先フォルダは / で始まるパスにしてください");
  return { ...(id ? { client_id: id } : {}), ...(dir ? { save_dir: normalize(dir) } : {}) };
}
