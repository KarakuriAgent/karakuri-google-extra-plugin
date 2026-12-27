import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolProviderRuntime } from "@karakuri/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultWorkDir, safeName, saveFile } from "../src/attachments.js";
import { type Fetch, GoogleLogin } from "../src/google.js";
import { parseSettings } from "../src/settings.js";
import { createToolDriver } from "../src/tools.js";

const invalid = (m: string, details?: unknown) => Object.assign(new Error(m), { details });
const b64 = (s: string) => Buffer.from(s).toString("base64url");
let dir: string;
beforeEach(async () => void (dir = await realpath(await mkdtemp(join(tmpdir(), "google-extra-")))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const MESSAGE = {
  internalDate: String(Date.parse("2026-12-20T16:00:00Z")),
  payload: {
    partId: "",
    mimeType: "multipart/mixed",
    parts: [
      { partId: "0", mimeType: "text/plain", filename: "", body: { data: b64("本文") } },
      { partId: "1", mimeType: "application/pdf", filename: "../請求書.pdf", body: { attachmentId: "ATT", size: 3 } },
      { partId: "2", mimeType: "text/csv", filename: "a.csv", body: { data: b64("x,y") } },
    ],
  },
};

function setup(o: { account?: string; refreshError?: string } = {}) {
  let secret: string | undefined;
  let now = Date.parse("2026-12-27T00:00:00Z");
  const calls: { url: string; body?: URLSearchParams }[] = [];
  let issued = 0;
  const fetch: Fetch = async (url, init) => {
    const body = init?.body as URLSearchParams | undefined;
    calls.push({ url, ...(body ? { body } : {}) });
    if (url === "https://oauth2.googleapis.com/token") {
      if (body?.get("grant_type") === "refresh_token" && o.refreshError) return Response.json({ error: o.refreshError }, { status: 400 });
      return Response.json({ access_token: `t${++issued}`, expires_in: 3600, ...(body?.get("grant_type") === "authorization_code" ? { refresh_token: "r" } : {}) });
    }
    expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer t${issued}`);
    if (url.endsWith("/profile")) return Response.json({ emailAddress: o.account ?? "me@example.com" });
    if (url.endsWith("/messages/m1?format=full")) return Response.json(MESSAGE);
    if (url.endsWith("/messages/m1/attachments/ATT")) return Response.json({ data: b64("PDF") });
    return new Response("{}", { status: 404 });
  };
  const p: ToolProviderRuntime = {
    id: "g",
    name: "仕事",
    config: { email: "me@example.com" },
    secret: async () => secret,
    setInternalSecret: async (_n, v) => ((secret = v), true),
  };
  const google = new GoogleLogin({ client: async () => ({ id: "cid", secret: "cs" }), invalid, fetch, now: () => now });
  const driver = createToolDriver({ google, fallbackDir: (id) => join(dir, "fallback", id), invalid, externalText: (s) => s });
  const login = async () => {
    const { url } = await google.login.start(p, { redirectUrl: "https://k.example/oauth/callback", userId: "u" });
    const q = new URL(url).searchParams;
    return { q, done: () => google.login.finish(new URLSearchParams({ state: q.get("state")!, code: "c" }), "u", async () => p) };
  };
  const run = (args: unknown, workDir: string | undefined = join(dir, "work")) => driver.execute(p, "save_attachments", args, { agentId: "bot", ...(workDir ? { workDir } : {}) } as never);
  return { p, google, driver, login, run, calls, advance: (ms: number) => void (now += ms) };
}
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content[0]!.text!;

describe("ログイン", () => {
  it("読み取りだけの権限で始め、戻ると使える", async () => {
    const t = setup();
    expect(await t.google.login.status(t.p)).toEqual({ state: "none" });
    const { q, done } = await t.login();
    expect(q.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly");
    expect(q.get("access_type")).toBe("offline");
    expect(await done()).toEqual({ providerId: "g" });
    expect(await t.google.login.status(t.p)).toEqual({ state: "ok" });
    const tools = await t.driver.discover(t.p, new AbortController().signal);
    expect(tools.map((x) => x.name)).toEqual(["save_attachments"]);
    expect(tools[0]!.description).toContain("me@example.com"); // Bot がアカウントを見分けられる
    expect(await done()).toBeUndefined(); // state は 1 回だけ
  });

  it("別のアカウントなら保存しない", async () => {
    const t = setup({ account: "other@example.com" });
    await expect((await t.login()).done()).rejects.toMatchObject({ details: { login: "failed" } });
    expect(await t.google.login.status(t.p)).toEqual({ state: "none" });
  });

  it("期限が切れたら 1 回だけ更新し、断られたらログインを求める", async () => {
    const t = setup();
    await (await t.login()).done();
    t.advance(3600_000);
    await Promise.all([t.google.get(t.p, "/profile"), t.google.get(t.p, "/profile")]);
    expect(t.calls.filter((c) => c.body?.get("grant_type") === "refresh_token")).toHaveLength(1);

    const x = setup({ refreshError: "invalid_grant" });
    await (await x.login()).done();
    x.advance(3600_000);
    await expect(x.google.get(x.p, "/profile")).rejects.toThrow("ログインしてください");
    expect(await x.google.login.status(x.p)).toEqual({ state: "required" });
  });
});

describe("save_attachments", () => {
  it("添付をフォルダの中に保存し、繰り返しても増やさない", async () => {
    const t = setup();
    await (await t.login()).done();
    const r = await t.run({ message_id: "m1" });
    expect(r.isError).toBeUndefined();
    await t.run({ message_id: "m1" });
    expect((await readdir(join(dir, "work/mail-attachments"))).sort()).toEqual(["2026-12-21_m1__請求書.pdf", "2026-12-21_m1_a.csv"]);
    expect(await readFile(join(dir, "work/mail-attachments", "2026-12-21_m1__請求書.pdf"), "utf8")).toBe("PDF");
  });

  it("選んだ添付だけを保存し、ない partId は知らせる", async () => {
    const t = setup();
    await (await t.login()).done();
    const r = await t.run({ message_id: "m1", part_ids: ["2", "9"] });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('"missingPartIds"');
    expect(await readdir(join(dir, "work/mail-attachments"))).toEqual(["2026-12-21_m1_a.csv"]);
  });

  it("作業フォルダのない Bot は既定の場所に保存する", async () => {
    const t = setup();
    await (await t.login()).done();
    await t.run({ message_id: "m1", part_ids: ["2"] }, "");
    expect(await readdir(join(dir, "fallback/bot/mail-attachments"))).toEqual(["2026-12-21_m1_a.csv"]);
    expect(defaultWorkDir("mail-man", "/h")).toBe("/h/karakuri-work/mail-man");
    expect(defaultWorkDir("a/b", "/h")).toMatch(/^\/h\/karakuri-work\/a_b_[0-9a-f]{8}$/);
  });

  it("保存先がリンクなら、外に書かない", async () => {
    const t = setup();
    await (await t.login()).done();
    await mkdir(join(dir, "work"));
    await mkdir(join(dir, "outside"));
    await symlink(join(dir, "outside"), join(dir, "work/mail-attachments"));
    await expect(t.run({ message_id: "m1" })).rejects.toThrow("リンク");
    expect(await readdir(join(dir, "outside"))).toEqual([]);
  });

  it("おかしな id と、見つからないメールを断る", async () => {
    const t = setup();
    await (await t.login()).done();
    await expect(t.run({ message_id: "../x" })).rejects.toThrow("message_id");
    await expect(t.run({ message_id: "none" })).rejects.toThrow("メールが見つかりません");
  });
});

it("ファイル名を安全にし、中身が違えば上書きしない", async () => {
  expect(safeName("../../.zshrc")).toBe("_.._.zshrc");
  expect(safeName("..")).toBe("attachment");
  expect(Buffer.byteLength(safeName(`${"あ".repeat(200)}.pdf`))).toBeLessThanOrEqual(180);
  expect(safeName(`${"あ".repeat(200)}.pdf`)).toMatch(/\.pdf$/);
  const a = await saveFile(dir, "a.pdf", Buffer.from("1"));
  const b = await saveFile(dir, "a.pdf", Buffer.from("2"));
  expect([a, b]).toEqual([join(dir, "a.pdf"), join(dir, "a (2).pdf")]);
});

it("設定の前後の空白を除く", () => {
  expect(parseSettings({ client_id: " a " })).toEqual({ client_id: "a" });
  expect(parseSettings({})).toEqual({});
});
