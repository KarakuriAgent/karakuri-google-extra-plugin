// Google へのログインと、トークンの保管・更新。アカウント（提供元）ごとに 1 つ持つ
import { createHash, randomBytes } from "node:crypto";
import type { LoginFailure, ToolDriver, ToolProviderRuntime } from "@karakuri/plugin-sdk";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const TOKEN_SECRET = "oauth";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const PENDING_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 60_000;

/** 提供元の秘密として、暗号化して置く */
interface Saved {
  /** 今の設定と違えば使わない */
  email: string;
  clientId: string;
  access: string;
  expiresAt: number;
  refresh: string;
  /** 更新を断られた。ログインし直すまで使えない */
  required?: boolean;
}

interface Client {
  id: string;
  secret: string;
}

interface Pending {
  providerId: string;
  userId: string;
  at: number;
  email: string;
  clientId: string;
  verifier: string;
  redirectUrl: string;
}

export interface GoogleDeps {
  client(): Promise<Client | undefined>;
  invalid(message: string, details?: unknown): Error;
  fetch?: Fetch;
  now?: () => number;
}

export const emailOf = (p: ToolProviderRuntime) => String(p.config.email ?? "").toLowerCase();

export class GoogleLogin {
  private readonly pending = new Map<string, Pending>();
  private readonly refreshing = new Map<string, Promise<string>>();

  constructor(private readonly d: GoogleDeps) {}

  readonly login: NonNullable<ToolDriver["login"]> = {
    status: async (p) => {
      const saved = await this.load(p);
      return { state: !saved ? "none" : saved.required ? "required" : "ok" };
    },
    start: async (p, o) => {
      const client = await this.client();
      const now = this.now();
      for (const [k, v] of this.pending) if (now - v.at > PENDING_TTL_MS) this.pending.delete(k);
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      this.pending.set(state, { providerId: p.id, userId: o.userId, at: now, email: emailOf(p), clientId: client.id, verifier, redirectUrl: o.redirectUrl });
      const q = new URLSearchParams({
        client_id: client.id,
        redirect_uri: o.redirectUrl,
        response_type: "code",
        scope: SCOPE,
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        // どちらもないと、更新用のトークンが渡されないことがある
        access_type: "offline",
        prompt: "consent",
        login_hint: emailOf(p),
      });
      return { url: `${AUTH_URL}?${q}` };
    },
    finish: async (params, userId, runtime) => {
      const state = params.get("state") ?? "";
      const cur = this.pending.get(state);
      if (!cur) return undefined;
      this.pending.delete(state); // 1 回だけ
      if (cur.userId !== userId) throw this.failed("failed", "ログインを始めたユーザーと違います");
      if (this.now() - cur.at > PENDING_TTL_MS) throw this.failed("expired", "時間が空きすぎました。もう一度ログインしてください");
      if (params.get("error") === "access_denied") throw this.failed("denied", "許可されませんでした");
      const code = params.get("code");
      if (!code) throw this.failed("failed", "ログインできませんでした");

      const p = await runtime(cur.providerId);
      const client = await this.client();
      if (emailOf(p) !== cur.email || client.id !== cur.clientId) throw this.failed("failed", "途中で設定が変わりました。もう一度ログインしてください");
      const t = await this.token({ client_id: client.id, client_secret: client.secret, grant_type: "authorization_code", code, redirect_uri: cur.redirectUrl, code_verifier: cur.verifier });
      if (!t.ok || !t.access || !t.refresh) throw this.failed("failed", "ログインを完了できませんでした。もう一度ログインしてください");

      // 別のアカウントを選んだまま気づかないと、違うメールを探し続けることになる
      const r = await this.send(`${API}/profile`, t.access);
      if (!r.ok) throw this.failed("failed", await reason(r));
      const { emailAddress } = (await r.json()) as { emailAddress?: string };
      if (emailAddress?.toLowerCase() !== cur.email) throw this.failed("failed", "設定したメールアドレスと違うアカウントでログインしました");
      const saved: Saved = { email: cur.email, clientId: client.id, access: t.access, expiresAt: t.expiresAt, refresh: t.refresh };
      if (!(await p.setInternalSecret(TOKEN_SECRET, JSON.stringify(saved)))) throw this.failed("failed", "途中で設定が変わりました。もう一度ログインしてください");
      return { providerId: p.id };
    },
    logout: async (p) => void (await p.setInternalSecret(TOKEN_SECRET, undefined)),
  };

  /** Gmail API から読む。path は users/me の下 */
  async get<T>(p: ToolProviderRuntime, path: string, signal?: AbortSignal): Promise<T> {
    let r = await this.send(API + path, await this.access(p), signal);
    if (r.status === 401) {
      await r.body?.cancel();
      r = await this.send(API + path, await this.access(p, true), signal);
    }
    if (!r.ok) throw this.d.invalid(await reason(r));
    return (await r.json()) as T;
  }

  private async access(p: ToolProviderRuntime, force = false): Promise<string> {
    const saved = await this.load(p);
    if (!saved || saved.required) throw this.loginRequired(p);
    if (!force && saved.expiresAt - 60_000 > this.now()) return saved.access;
    // 並んだ呼び出しは、1 回の更新を待つ
    const running = this.refreshing.get(p.id);
    if (running) return running;
    const next = this.refresh(p, saved).finally(() => this.refreshing.delete(p.id));
    this.refreshing.set(p.id, next);
    return next;
  }

  private async refresh(p: ToolProviderRuntime, saved: Saved): Promise<string> {
    const client = await this.client();
    const t = await this.token({ client_id: client.id, client_secret: client.secret, grant_type: "refresh_token", refresh_token: saved.refresh });
    if (t.error === "invalid_grant") {
      await p.setInternalSecret(TOKEN_SECRET, JSON.stringify({ ...saved, required: true }));
      throw this.loginRequired(p);
    }
    if (!t.ok || !t.access) throw this.d.invalid("Google のログインを更新できませんでした。時間をおいて試してください");
    const next: Saved = { ...saved, access: t.access, expiresAt: t.expiresAt, refresh: t.refresh ?? saved.refresh };
    if (!(await p.setInternalSecret(TOKEN_SECRET, JSON.stringify(next)))) throw this.loginRequired(p);
    return t.access;
  }

  private async token(body: Record<string, string>) {
    const r = await this.fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(body), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
    return { ok: r.ok, access: j.access_token, refresh: j.refresh_token, expiresAt: this.now() + (j.expires_in ?? 0) * 1000, error: j.error };
  }

  private send(url: string, token: string, signal?: AbortSignal): Promise<Response> {
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    return this.fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: signal ? AbortSignal.any([signal, limit]) : limit });
  }

  private async load(p: ToolProviderRuntime): Promise<Saved | undefined> {
    const raw = await p.secret(TOKEN_SECRET);
    if (!raw) return undefined;
    const saved = JSON.parse(raw) as Saved;
    return saved.email === emailOf(p) && saved.clientId === (await this.d.client())?.id ? saved : undefined;
  }

  private async client(): Promise<Client> {
    const c = await this.d.client();
    if (!c) throw this.d.invalid("先に、プラグインの設定で Google のクライアント ID とシークレットを入れてください");
    return c;
  }

  private loginRequired = (p: ToolProviderRuntime) => this.d.invalid(`「${p.name}」にログインしてください（設定の「道具」）`);
  private failed = (login: LoginFailure, message: string) => this.d.invalid(message, { login });
  private fetch: Fetch = (url, init) => (this.d.fetch ?? fetch)(url, init);
  private now = () => (this.d.now ?? Date.now)();
}

async function reason(r: Response): Promise<string> {
  const body = await r.text().catch(() => "");
  if (r.status === 404) return "メールが見つかりません。message_id と、使ったアカウントが合っているか確かめてください";
  if (/SERVICE_DISABLED|accessNotConfigured/.test(body)) return "Google Cloud のプロジェクトで Gmail API が有効になっていません";
  if (r.status === 429) return "Gmail の利用回数の上限に達しました。時間をおいて試してください";
  return `Gmail から取得できませんでした（${r.status}）`;
}
