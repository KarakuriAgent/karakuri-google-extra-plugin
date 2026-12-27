import type { PluginSettingField } from "@karakuri/plugin-sdk";

export const SETTING_FIELDS: PluginSettingField[] = [
  { name: "client_id", label: "Google のクライアント ID", type: "text", required: true, hint: "公式の Gmail MCP に使っているものと同じでかまいません。そのプロジェクトで Gmail API を有効にしてください" },
  { name: "client_secret", label: "クライアント シークレット", type: "secret", required: true },
];

export function parseSettings(raw: Record<string, unknown>): Record<string, unknown> {
  const id = typeof raw.client_id === "string" ? raw.client_id.trim() : "";
  return id ? { client_id: id } : {};
}
