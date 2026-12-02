/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as vscode from 'vscode';
import { generatePkce } from './pkce';
import { getRestrictedSetting } from './config';
import { resolveDaemonUrl, resolveUrlProtocol } from './productConfig';
import { isDeadRefreshToken, parseStoredSession, planRefresh, sameSession, type Session } from './sessionSync';
import type * as contract from './contract';

// Dependency-free Supabase/GoTrue client for the editor. Supports PKCE-protected
// OAuth and magic-link flows. Session stored in VS Code SecretStorage, access token
// refreshed just before expiry. The access_token is sent to the daemon as
// `Authorization: Bearer` — the shared cross-client auth contract.

const SESSION_KEY = 'celiador.session';
/** Refresh this long before the access token expires. */
const REFRESH_LEAD_SECONDS = 120;
/** Retry delay after a failed background refresh (e.g. offline). */
const REFRESH_RETRY_MS = 60_000;
const PKCE_KEY = 'celiador.pkce';
// VS Code routes deep links as <urlProtocol>://<publisher>.<extension><path> to
// the extension's UriHandler. The scheme is the build channel's (product.json
// `urlProtocol`: celiador, celiador-test, celiador-dev — CHANNELS.md), so each
// channel returns to its own app. The environment's GoTrue redirect allowlist
// must contain it.
export function authRedirect(): string {
  return `${resolveUrlProtocol()}://celiador.celiador-ai/auth-callback`;
}

/** Best-effort email from a JWT payload (no verification — display only). */
function jwtEmail(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : undefined;
  } catch {
    return undefined;
  }
}

interface PkceState {
  verifier: string;
  expiresAt: number;
}

/**
 * Which sign-in routes the server offers (`/api/config` → `signIn`). Partial on
 * purpose: this client treats a missing flag as offered.
 */
export type SignInMethods = Partial<contract.SignInMethods>;

/** A GoTrue error answer, with its HTTP status and (newer GoTrue) machine-readable code. */
class GoTrueError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

export class Auth implements vscode.Disposable {
  private cached: Session | null | undefined;
  private supaConfig: { base: string; anonKey: string; signIn?: SignInMethods } | undefined;
  /** The daemon URL and Supabase override {@link supaConfig} was fetched for. */
  private supaConfigKey: string | undefined;
  private readonly onChange = new vscode.EventEmitter<void>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** The in-flight refresh, so the timer and an on-demand refresh share one GoTrue call. */
  private refreshing: Promise<Session> | undefined;
  private readonly secretsSub: vscode.Disposable;
  /** Fires whenever the signed-in state changes (sign in/out/refresh), in this window or another. */
  readonly onDidChange = this.onChange.event;

  constructor(private readonly secrets: vscode.SecretStorage) {
    // Every window runs its own copy of this class, but they share SecretStorage.
    // Follow sign-in, sign-out and refreshes made by other windows (e.g. signing in
    // from an editor window while the Agents window is open — #81).
    this.secretsSub = secrets.onDidChange((e) => {
      if (e.key === SESSION_KEY) {
        void this.syncFromStorage();
      }
    });
  }

  dispose(): void {
    if (this.refreshTimer) {clearTimeout(this.refreshTimer);}
    this.refreshTimer = undefined;
    this.secretsSub.dispose();
    this.onChange.dispose();
  }

  /** Adopt whatever SecretStorage holds now, if it differs from this window's copy. */
  private async syncFromStorage(): Promise<Session | null> {
    const stored = parseStoredSession(await this.secrets.get(SESSION_KEY));
    if (this.cached !== undefined && sameSession(this.cached, stored)) {
      return this.cached;
    }
    this.adopt(stored);
    return stored;
  }

  private adopt(s: Session | null): void {
    this.cached = s;
    if (s) {
      this.scheduleRefresh(s);
    } else if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    this.onChange.fire();
  }

  private daemonUrl(): string {
    return resolveDaemonUrl();
  }

  /**
   * Resolve the Supabase base URL + anon key (setting override → /api/config).
   * Only an answer from the daemon is cached, and only for the daemon and
   * override it came from: a failed first fetch (offline at startup) is retried
   * on the next call, and a changed `celiador.daemonUrl` asks the new daemon.
   */
  private async supa(): Promise<{ base: string; anonKey: string; signIn?: SignInMethods }> {
    const daemon = this.daemonUrl();
    const override = getRestrictedSetting<string>('supabaseUrl', '');
    const key = `${daemon}\n${override}`;
    if (this.supaConfig && this.supaConfigKey === key) {return this.supaConfig;}
    // Parsed loosely: any of it may be missing (an older daemon, or not a daemon at all).
    let cfg: Partial<contract.Config> | undefined;
    try {
      const res = await fetch(`${daemon}/api/config`, { headers: { Accept: 'application/json' } });
      if (res.ok) {cfg = (await res.json()) as Partial<contract.Config>;}
    } catch {
      /* fall back to daemon URL, uncached */
    }
    const base = (override || cfg?.supabaseUrl || daemon).replace(/\/+$/, '');
    const config = { base, anonKey: cfg?.supabaseAnonKey || '', signIn: cfg?.signIn && typeof cfg.signIn === 'object' ? cfg.signIn : undefined };
    if (cfg) {
      this.supaConfig = config;
      this.supaConfigKey = key;
    }
    return config;
  }

  /**
   * The sign-in routes this server actually offers, so the picker never shows a
   * dead button (GitHub is off unless the environment has an OAuth app; magic
   * links need mail). Prefers the daemon's `signIn` flags; an older daemon is
   * asked through GoTrue's public settings. Unknown means offered.
   */
  async signInMethods(): Promise<{ password: boolean; magicLink: boolean; github: boolean }> {
    const { base, anonKey, signIn } = await this.supa();
    if (signIn) {
      return { password: signIn.password !== false, magicLink: signIn.magicLink !== false, github: signIn.github !== false };
    }
    try {
      const res = await fetch(`${base}/auth/v1/settings`, { headers: { apikey: anonKey, Accept: 'application/json' } });
      if (res.ok) {
        const settings: any = await res.json();
        const email = settings?.external?.email !== false;
        return { password: email, magicLink: email, github: settings?.external?.github === true };
      }
    } catch {
      /* unreachable → offer everything, as before */
    }
    return { password: true, magicLink: true, github: true };
  }

  private async gotrue(pathAndQuery: string, body: unknown): Promise<any> {
    const { base, anonKey } = await this.supa();
    const res = await fetch(`${base}/auth/v1/${pathAndQuery}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: anonKey, Authorization: `Bearer ${anonKey}` },
      body: JSON.stringify(body),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new GoTrueError(
        data?.error_description || data?.msg || data?.message || data?.error || `HTTP ${res.status}`,
        res.status,
        typeof data?.error_code === 'string' ? data.error_code : undefined,
      );
    }
    return data;
  }

  private toSession(data: any): Session {
    const now = Math.floor(Date.now() / 1000);
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Number(data.expires_at) || now + Number(data.expires_in || 3600),
      email: data.user?.email || data.email || jwtEmail(data.access_token),
    };
  }

  // ---- PKCE helpers ---------------------------------------------------------

  private async storePkce(verifier: string): Promise<void> {
    const state: PkceState = { verifier, expiresAt: Date.now() + 10 * 60 * 1000 };
    await this.secrets.store(PKCE_KEY, JSON.stringify(state));
  }

  private async consumePkce(): Promise<string | null> {
    const raw = await this.secrets.get(PKCE_KEY);
    await this.secrets.delete(PKCE_KEY);
    if (!raw) {return null;}
    try {
      const state: PkceState = JSON.parse(raw);
      if (state.expiresAt < Date.now()) {return null;}
      return state.verifier;
    } catch {
      return null;
    }
  }

  // ---- sign-in methods ------------------------------------------------------

  async signInWithPassword(email: string, password: string): Promise<void> {
    await this.store(this.toSession(await this.gotrue('token?grant_type=password', { email, password })));
  }

  async signUp(email: string, password: string): Promise<boolean> {
    const data = await this.gotrue('signup', { email, password });
    if (data.access_token) {
      await this.store(this.toSession(data));
      return true; // email confirmation disabled → immediate session
    }
    return false; // confirmation email sent; user must confirm
  }

  /**
   * Email a one-time sign-in code. The same email carries a magic link; the PKCE
   * verifier stored here lets that link finish through {@link handleCallback},
   * while the code works anywhere (e.g. the email read on a phone) through
   * {@link verifyEmailCode}. The code only appears if the environment's GoTrue
   * email template includes `{{ .Token }}`.
   */
  async sendEmailCode(email: string): Promise<void> {
    const { verifier, challenge } = await generatePkce();
    await this.storePkce(verifier);
    await this.gotrue(`otp?redirect_to=${encodeURIComponent(authRedirect())}`, {
      email,
      create_user: true,
      code_challenge: challenge,
      code_challenge_method: 's256',
    });
  }

  /** Finish an emailed-code sign-in. */
  async verifyEmailCode(email: string, code: string): Promise<void> {
    await this.store(this.toSession(await this.gotrue('verify', { type: 'email', email, token: code })));
  }

  async signInWithGitHub(): Promise<void> {
    const { base } = await this.supa();
    const { verifier, challenge } = await generatePkce();
    await this.storePkce(verifier);
    const url = `${base}/auth/v1/authorize?provider=github&redirect_to=${encodeURIComponent(authRedirect())}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=s256`;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  /** Handle celiador://auth-callback — exchange PKCE code for tokens. */
  async handleCallback(uri: vscode.Uri): Promise<boolean> {
    const query = new URLSearchParams(uri.query);
    const fragment = new URLSearchParams(uri.fragment);
    
    // Reject implicit flow tokens
    if (fragment.get('access_token')) {
      throw new Error('Implicit flow tokens rejected. Use PKCE authorization code flow.');
    }

    const code = query.get('code');
    if (!code) {return false;}

    const verifier = await this.consumePkce();
    if (!verifier) {
      throw new Error('No pending sign-in flow (PKCE verifier missing or expired).');
    }

    // Exchange authorization code for tokens via PKCE
    const data = await this.gotrue('token?grant_type=pkce', {
      auth_code: code,
      code_verifier: verifier,
    });

    await this.store(this.toSession(data));
    return true;
  }

  // ---- session state --------------------------------------------------------

  private async store(s: Session): Promise<void> {
    this.cached = s;
    await this.secrets.store(SESSION_KEY, JSON.stringify(s));
    this.scheduleRefresh(s);
    this.onChange.fire();
  }

  private async load(): Promise<Session | null> {
    if (this.cached !== undefined) {return this.cached;}
    const stored = parseStoredSession(await this.secrets.get(SESSION_KEY));
    if (this.cached !== undefined) {return this.cached;} // set meanwhile (sign-in or sync)
    this.cached = stored;
    if (this.cached) {this.scheduleRefresh(this.cached);}
    return this.cached;
  }

  /**
   * Refresh the session shortly before it expires. Consumers that were handed a token
   * once (the agent host's daemon transport, via the auth provider) never ask again, so
   * without this every request fails with 401 an hour after sign-in. A refresh goes
   * through `store`, which fires `onDidChange` and re-forwards the new token.
   */
  private scheduleRefresh(s: Session, delayMs?: number): void {
    if (this.refreshTimer) {clearTimeout(this.refreshTimer);}
    const dueMs = delayMs ?? Math.max(5_000, (s.expires_at - REFRESH_LEAD_SECONDS) * 1000 - Date.now());
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.cached !== s) {return;} // superseded by a newer session or a sign-out
      this.refresh(s).catch(() => this.scheduleRefresh(s, REFRESH_RETRY_MS));
    }, dueMs);
  }

  async signOut(): Promise<void> {
    if (this.refreshTimer) {clearTimeout(this.refreshTimer);}
    this.refreshTimer = undefined;
    this.cached = null;
    await this.secrets.delete(SESSION_KEY);
    this.onChange.fire();
  }

  async isSignedIn(): Promise<boolean> {
    return !!(await this.load());
  }

  async currentEmail(): Promise<string | undefined> {
    return (await this.load())?.email;
  }

  private refresh(s: Session): Promise<Session> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh(s).finally(() => { this.refreshing = undefined; });
    }
    return this.refreshing;
  }

  private async doRefresh(s: Session): Promise<Session> {
    // Another window may already have rotated this session (or signed out). Its
    // refresh token is single use, so take the stored session rather than spend it.
    const before = planRefresh(s, parseStoredSession(await this.secrets.get(SESSION_KEY)));
    if (before.kind === 'signedOut') {
      if (this.cached !== null) {this.adopt(null);}
      throw new Error('Not signed in.');
    }
    if (before.kind === 'adopt') {
      if (!sameSession(this.cached, before.session)) {this.adopt(before.session);}
      return before.session;
    }
    try {
      const next = this.toSession(await this.gotrue('token?grant_type=refresh_token', { refresh_token: s.refresh_token }));
      await this.store(next);
      return next;
    } catch (err) {
      // Lost a race with another window refreshing the same token: use its result.
      const after = planRefresh(s, parseStoredSession(await this.secrets.get(SESSION_KEY)));
      if (after.kind === 'adopt') {
        if (!sameSession(this.cached, after.session)) {this.adopt(after.session);}
        return after.session;
      }
      // The refresh token is dead (revoked, expired or the account is gone):
      // retrying can never work, so sign out and say so instead of retrying forever.
      if (after.kind === 'refresh' && this.supaConfig && isDeadRefreshToken(err instanceof GoTrueError ? err.status : undefined)) {
        await this.signOut();
        void vscode.window.showWarningMessage('Your Celiador session has ended. Sign in again to keep using Celiador.', 'Sign In').then((choice) => {
          if (choice) {void vscode.commands.executeCommand('celiador.signIn');}
        });
      }
      throw err;
    }
  }

  /** Force a refresh (used after a daemon 401). Returns false if not signed in. */
  async tryRefresh(): Promise<boolean> {
    const s = await this.load();
    if (!s) {return false;}
    try {
      await this.refresh(s);
      return true;
    } catch {
      return false;
    }
  }

  /** A valid access token, refreshing within 60s of expiry. Throws if signed out. */
  async getAccessToken(): Promise<string> {
    let s = await this.load();
    if (!s) {throw new Error('Not signed in.');}
    if (s.expires_at - Math.floor(Date.now() / 1000) < 60) {
      s = await this.refresh(s);
    }
    return s.access_token;
  }
}
