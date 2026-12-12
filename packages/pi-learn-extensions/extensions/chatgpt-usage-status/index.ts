import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const STATUS_ID = "chatgpt-usage";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CACHE_MS = 60_000;
const REFRESH_SKEW_MS = 30_000;
type Provider = "openai" | "openai-codex";
const USAGE_SETTINGS = "https://chatgpt.com/settings/usage";
const API_KEY_WARNING = "OpenAI đang dùng API key. Dùng /login openai để chuyển sang Sign in with ChatGPT.";

function accountProvider(ctx: any): Provider {
  return ctx.model?.provider === "openai" ? "openai" : "openai-codex";
}
const GLOBAL_USAGE_KEY = "__piChatGptUsageStatus";

type ProviderCredential = Partial<AuthRecord> | { type: "api_key" };

type AuthRecord = {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  clientId?: string;
  scopes?: string[];
  accountId?: string;
  username?: string;
};

type JwtClaims = {
  chatgpt_account_id?: string;
  email?: string;
  preferred_username?: string;
  name?: string;
  nickname?: string;
  organizations?: Array<{ id?: string }>;
  "https://api.openai.com/profile"?: { email?: string; email_verified?: boolean };
  "https://api.openai.com/auth"?: { chatgpt_account_id?: string };
};

type RawWindow = {
  used_percent?: number | null;
  limit_window_seconds?: number | null;
  reset_at?: number | null;
} | null;

type RawUsagePayload = {
  plan_type?: string | null;
  rate_limit?: {
    primary_window?: RawWindow | null;
    secondary_window?: RawWindow | null;
  } | null;
} | null;

type UsageWindow = {
  label: string;
  used: number;
  remaining: number;
  resetAt?: number;
};

type UsageSnapshot = {
  fetchedAt: number;
  plan: string;
  username?: string;
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
};

type UsageState =
  | { kind: "idle"; fetchedAt: number }
  | { kind: "disabled"; fetchedAt: number; message: string }
  | { kind: "error"; fetchedAt: number; message: string; snapshot?: UsageSnapshot }
  | { kind: "ready"; fetchedAt: number; snapshot: UsageSnapshot };

type GlobalUsageStatus = {
  username?: string;
  fiveHour?: Pick<UsageWindow, "label" | "used" | "remaining" | "resetAt">;
  weekly?: Pick<UsageWindow, "label" | "used" | "remaining" | "resetAt">;
  stale?: boolean;
  updatedAt: number;
};

type LoadedAuth = {
  auth: AuthRecord;
  source: "pi" | "opencode";
  providerKey: string;
};

type StoredChatGptAccount = AuthRecord & {
  linkedCodexId?: string;
  accountId: string;
  label?: string;
  addedAt: number;
  lastUsedAt?: number;
};

type StoredAccountsFile = {
  activeAccountId?: string;
  accounts: StoredChatGptAccount[];
};

type AuthPromptCompat = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  signal?: AbortSignal;
  options?: ReadonlyArray<{ id: string; label: string; description?: string }>;
};

type AuthEventCompat =
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string }
  | { type: "info"; message: string; links?: ReadonlyArray<{ url: string; label?: string }> }
  | { type: "progress"; message: string };

// One lifetime per extension factory, never reactivated by a later session_start.
// Every async continuation checks this lifetime before touching its command ctx.
class UsageSession {
  readonly lifetime = new AbortController();
  usage = new AbortController();
  cache: UsageState = { kind: "idle", fetchedAt: 0 };
  pending: Promise<UsageState | undefined> | undefined;
  timer: ReturnType<typeof setInterval> | undefined;
  readonly widgetTimers = new Set<ReturnType<typeof setTimeout>>();
  activeProvider?: Provider;
  quotaPair?: string;

  check() {
    this.lifetime.signal.throwIfAborted();
  }

  // This catches cancellation while work settles, not between this promise's
  // resolution and its caller resuming. Callers must check() in that continuation
  // before accessing ctx, publishing usage, or starting another side effect.
  async wait<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } finally {
      this.check();
    }
  }

  async run(work: () => Promise<void>) {
    if (this.lifetime.signal.aborted) return;
    try {
      await work();
    } catch (error) {
      if (!this.lifetime.signal.aborted) throw error;
    }
  }

  resetUsage() {
    this.quotaPair = undefined;
    this.usage.abort();
    this.usage = new AbortController();
    this.cache = { kind: "idle", fetchedAt: 0 };
    this.pending = undefined;
  }
}

export default function (pi: ExtensionAPI) {
  const session = new UsageSession();
  const whenActive = (work: (ctx: any) => Promise<void>) => async (_args: unknown, ctx: any) => {
    await session.run(async () => {
      if (!ctx.hasUI) return;
      await work(ctx);
    });
  };

  pi.on("session_start", whenActive(async (ctx) => {
    await session.wait(updateVisibility(session, ctx));
    session.check();
    if (session.timer) return;
    session.timer = setInterval(() => {
      if (session.activeProvider === "openai-codex") void session.run(() => refreshGlobalUsage(session, false));
      if (session.activeProvider === "openai" && session.quotaPair) {
        void session.run(() => showOpenAIUsage(session, undefined, false));
      }
    }, CACHE_MS);
  }));

  pi.on("model_select", whenActive(async (ctx) => {
    await updateVisibility(session, ctx, true);
  }));

  pi.on("agent_end", whenActive(async (ctx) => {
    if (session.activeProvider) await updateVisibility(session, ctx, true);
  }));

  pi.on("session_shutdown", async (_event, ctx) => {
    if (session.lifetime.signal.aborted) return;
    session.lifetime.abort();
    session.resetUsage();
    session.activeProvider = undefined;
    if (session.timer) clearInterval(session.timer);
    session.timer = undefined;
    for (const timeout of session.widgetTimers) clearTimeout(timeout);
    session.widgetTimers.clear();
    clearGlobalUsage();
    if (!ctx.hasUI) return;
    ctx.ui?.setStatus(STATUS_ID, undefined);
    ctx.ui?.setWidget(STATUS_ID, undefined);
  });

  for (const force of [false, true]) {
    pi.registerCommand(force ? "chatgpt-usage-refresh" : "chatgpt-usage", {
      description: force ? "Refresh ChatGPT usage" : "Hiển thị ChatGPT usage",
      handler: async (args, ctx) => session.run(async () => {
        if (!ctx.hasUI) return;
        if (ctx.model?.provider === "openai") {
          return showOpenAIUsage(session, ctx, true, force, args.trim() === "unlink");
        }
        if (!isCodex(ctx)) {
          ctx.ui.notify("Chọn model openai, openai-codex hoặc chatgpt để xem usage.", "info");
          return;
        }
        await showDetails(session, ctx, force);
      }),
    });
  }

  pi.registerCommand("chatgpt-login", {
    description: "Đăng nhập ChatGPT [openai | openai-codex]",
    handler: async (args, ctx) => session.run(async () => {
      if (!ctx.hasUI) return;
      let provider = args.trim();
      if (!provider) {
        const options = ["OpenAI — Sign in with ChatGPT", "Codex — ChatGPT"];
        if (getModelRuntime(ctx)?.getProvider?.("openai")?.auth?.oauth) {
          const choice = await session.wait(ctx.ui.select("Đăng nhập ChatGPT", options, { signal: session.lifetime.signal }));
          session.check();
          if (!choice) return;
          provider = choice === options[0] ? "openai" : "openai-codex";
        } else provider = accountProvider(ctx);
      }
      if (provider !== "openai" && provider !== "openai-codex") {
        ctx.ui.notify("Dùng /chatgpt-login openai hoặc /chatgpt-login openai-codex.", "error");
        return;
      }
      await loginChatGptAccount(session, pi, ctx, provider);
    }),
  });

  pi.registerCommand("chatgpt-switch", {
    description: "Chuyển account trong provider hiện tại",
    handler: whenActive((ctx) => switchChatGptAccount(session, ctx)),
  });

  pi.registerCommand("chatgpt-accounts", {
    description: "Liệt kê các tài khoản ChatGPT đã lưu",
    handler: whenActive((ctx) => showChatGptAccounts(session, ctx)),
  });

  pi.registerCommand("chatgpt-delete", {
    description: "Xoá một hoặc tất cả tài khoản trong provider hiện tại",
    handler: whenActive((ctx) => deleteChatGptAccount(session, ctx)),
  });

  pi.registerCommand("chatgpt-logout", {
    description: "Alias của /chatgpt-delete",
    handler: whenActive((ctx) => deleteChatGptAccount(session, ctx)),
  });
}

// Direct OAuth is for inference only. Use the active Codex grant for quota,
// never a saved/inactive account or an OpenCode fallback. A timer has no ctx.
async function showOpenAIUsage(session: UsageSession, ctx: any, details: boolean, force = false, unlink = false): Promise<void> {
  const signal = session.usage.signal;
  const ui = ctx?.ui;
  const [direct, codex] = ctx
    ? await session.wait(Promise.all([readProviderCredential(ctx, "openai"), readProviderCredential(ctx, "openai-codex")]))
    : await session.wait(readQuotaCredentials());
  session.check();
  if (signal.aborted || (ctx && ctx.model?.provider !== "openai")) return;

  function disable(message: string) {
    session.resetUsage();
    clearGlobalUsage();
    ui?.setStatus(STATUS_ID, undefined);
    ui?.setWidget(STATUS_ID, undefined);
    if (details) ui.notify(message, "info");
  }

  const account = accountFromCredential(direct, "openai");
  if (!account || ctx?.modelRegistry?.isUsingOAuth?.(ctx.model) === false) {
    return disable("Cần Sign in with ChatGPT (/login openai). API key không có usage ChatGPT.");
  }
  if (unlink) {
    await session.wait(updateAccountsStoreLocked("openai", (store) => {
      const item = store.accounts.find((entry) => entry.accountId === account.accountId);
      if (item) delete item.linkedCodexId;
    }));
    session.check();
    if (!signal.aborted) disable("Đã bỏ liên kết thủ công với quota Codex.");
    return;
  }

  let source = accountFromCredential(codex, "openai-codex");
  if (!source || (codex?.type === "oauth" && codex.clientId)) {
    return disable("Dùng /chatgpt-login openai-codex với cùng tài khoản rồi chạy /chatgpt-usage. " + USAGE_SETTINGS);
  }
  // Organization IDs and email addresses do not identify a ChatGPT workspace.
  const claims = parseJwtClaims(account.access);
  const knownId = (direct?.type === "oauth" && direct.accountId)
    || claims?.chatgpt_account_id || claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (knownId && knownId !== source.accountId) {
    return disable("OpenAI và Codex khác tài khoản. Đăng nhập lại Codex cùng tài khoản. " + USAGE_SETTINGS);
  }
  const store = await session.wait(loadAccountsStore("openai"));
  session.check();
  if (signal.aborted) return;
  const linked = store.accounts.find((item) => item.accountId === account.accountId)?.linkedCodexId;
  if (!knownId && linked !== source.accountId) {
    if (!details) return disable("");
    const choice = await session.wait(ui.select(
      `OpenAI ${accountDisplayName(account)} và Codex ${accountDisplayName(source)} có cùng tài khoản và workspace không?`,
      ["Không", "Có, liên kết quota"], { signal },
    ));
    session.check();
    if (signal.aborted) return;
    if (choice !== "Có, liên kết quota") return disable("Chưa liên kết. Xem hạn mức tại " + USAGE_SETTINGS);
    // Check both registrations again after the dialog before saving the link.
    const [latest, latestCodex] = await session.wait(Promise.all([
      readProviderCredential(ctx, "openai"), readProviderCredential(ctx, "openai-codex"),
    ]));
    session.check();
    if (signal.aborted) return;
    const confirmed = accountFromCredential(latest, "openai");
    if (confirmed?.accountId !== account.accountId || accountFromCredential(latestCodex, "openai-codex")?.accountId !== source.accountId) {
      return disable("Tài khoản đã thay đổi. Chạy lại /chatgpt-usage.");
    }
    await session.wait(upsertStoredAccount({ ...confirmed, linkedCodexId: source.accountId }, true, "openai"));
    session.check();
    if (signal.aborted) return;
  }

  const pair = account.accountId + ":" + source.accountId;
  if (session.quotaPair !== pair) {
    session.resetUsage();
    clearGlobalUsage();
    session.quotaPair = pair;
  }
  const current = session.usage.signal;
  if (source.expires <= Date.now()) {
    // Pi serializes rotations with other credential writes. The background
    // timer has no live runtime; defer refresh until an event or command.
    if (!ctx) return;
    const runtime = getModelRuntime(ctx);
    try {
      await session.wait(runtime.getAuth("openai-codex", { signal: current }));
    } catch {
      session.check();
      if (!current.aborted) disable("Không refresh được Codex. Dùng /chatgpt-login openai-codex.");
      return;
    }
    session.check();
    if (current.aborted) return;
    const fresh = await session.wait(readProviderCredential(ctx, "openai-codex"));
    session.check();
    if (current.aborted) return;
    source = accountFromCredential(fresh, "openai-codex");
    if (!source || source.expires <= Date.now() || pair !== account.accountId + ":" + source.accountId) {
      return disable("Kiểm tra đăng nhập Codex rồi chạy lại /chatgpt-usage.");
    }
  }
  const state = await session.wait(fetchUsage(session, force, source));
  session.check();
  if (!state || current.aborted) return;
  applyUsageState(state);
  ui?.setStatus(STATUS_ID, undefined);
  if (details) {
    const lines = renderDetails(ui.theme, state);
    lines.splice(2, 0, "Nguồn: Codex · Không bao gồm giới hạn riêng của ứng dụng.", USAGE_SETTINGS);
    ui.setWidget(STATUS_ID, lines, { placement: "belowEditor" });
    hideWidgetLater(session, ui);
  }
}

async function readQuotaCredentials(): Promise<[ProviderCredential?, ProviderCredential?]> {
  const store = await readJson(piAuthPath());
  return [store.openai as ProviderCredential, store["openai-codex"] as ProviderCredential];
}

function isCodex(ctx: any) {
  return ctx.model?.provider === "openai-codex" || ctx.model?.provider === "chatgpt";
}

async function updateVisibility(session: UsageSession, ctx: any, force = false) {
  const provider = ctx.model?.provider === "openai" ? "openai" : isCodex(ctx) ? "openai-codex" : undefined;
  const ui = ctx.ui;
  if (session.activeProvider !== provider || !provider) {
    session.resetUsage();
    session.activeProvider = provider;
    clearGlobalUsage();
    ui?.setStatus(STATUS_ID, undefined);
    ui?.setWidget(STATUS_ID, undefined);
  }
  if (!provider) return;
  if (provider === "openai") return showOpenAIUsage(session, ctx, false, force);

  const usageSignal = session.usage.signal;
  const state = await session.wait(fetchUsage(session, force));
  session.check();
  if (!state || usageSignal.aborted) return;
  if (session.activeProvider !== "openai-codex") {
    clearGlobalUsage();
    return;
  }
  applyUsageState(state);

  // Aurora UI reads the shared state and paints it on the lower input border.
  // Keep the normal footer clean (avoid duplicate status line below editor).
  ui?.setStatus(STATUS_ID, undefined);
  ui?.setWidget(STATUS_ID, undefined);
}

async function refreshGlobalUsage(session: UsageSession, force = false) {
  const usageSignal = session.usage.signal;
  const state = await session.wait(fetchUsage(session, force));
  session.check();
  if (state && !usageSignal.aborted && session.activeProvider === "openai-codex") applyUsageState(state);
}

function applyUsageState(state: UsageState) {
  const snapshot = getSnapshot(state);
  if (snapshot) setGlobalUsage(snapshot, state.kind === "error");
  else clearGlobalUsage();
}

async function showDetails(session: UsageSession, ctx: any, force: boolean) {
  const ui = ctx.ui;
  const theme = ui.theme;
  ui.setWidget(STATUS_ID, [theme.fg("dim", "Đang lấy ChatGPT usage…")], { placement: "belowEditor" });
  const usageSignal = session.usage.signal;
  const state = await session.wait(fetchUsage(session, force));
  session.check();
  if (!state || usageSignal.aborted) return;
  applyUsageState(state);
  ui.setStatus(STATUS_ID, undefined);
  ui.setWidget(STATUS_ID, renderDetails(theme, state), { placement: "belowEditor" });
  hideWidgetLater(session, ui);
}

function hideWidgetLater(session: UsageSession, ui: any) {
  session.check();
  const timeout = setTimeout(() => {
    session.widgetTimers.delete(timeout);
    if (!session.lifetime.signal.aborted) ui.setWidget(STATUS_ID, undefined);
  }, 12_000);
  session.widgetTimers.add(timeout);
}

async function fetchUsage(session: UsageSession, force = false, linked?: StoredChatGptAccount): Promise<UsageState | undefined> {
  if (session.pending) return session.pending;
  if (!force && session.cache.kind === "ready" && Date.now() - session.cache.fetchedAt < CACHE_MS) return session.cache;

  const signal = AbortSignal.any([session.lifetime.signal, session.usage.signal]);
  const request = readUsage(signal, linked)
    .catch((error) => {
      if (signal.aborted) return undefined;
      const message = errorMessage(error);
      if (session.cache.kind === "ready") {
        return { kind: "error", fetchedAt: Date.now(), message, snapshot: session.cache.snapshot } satisfies UsageState;
      }
      return { kind: "error", fetchedAt: Date.now(), message } satisfies UsageState;
    })
    .then((state) => {
      // An adapter may finish even after abort. This also guards deduplicated callers.
      if (signal.aborted || !state) return undefined;
      session.cache = state;
      return state;
    })
    .finally(() => {
      if (session.pending === request) session.pending = undefined;
    });
  session.pending = request;
  return request;
}

async function readUsage(signal: AbortSignal, linked?: StoredChatGptAccount): Promise<UsageState> {
  const loaded = linked ? { auth: linked } : await loadChatGptOauth();
  signal.throwIfAborted();
  if (!loaded) {
    return {
      kind: "disabled",
      fetchedAt: Date.now(),
      message: "Không tìm thấy OAuth token cho ChatGPT Plus/Pro. Hãy chạy /chatgpt-login hoặc /login openai-codex.",
    };
  }

  const headers = new Headers({ authorization: `Bearer ${loaded.auth.access}` });
  if (loaded.auth.accountId) headers.set("ChatGPT-Account-Id", loaded.auth.accountId);

  const response = await fetch(USAGE_URL, { method: "GET", headers, signal, redirect: "error" });
  signal.throwIfAborted();
  if (!response.ok) throw new Error(`usage request failed: ${response.status}`);

  const payload = (await response.json()) as RawUsagePayload;
  signal.throwIfAborted();
  const snapshot = normalizeUsage(payload);
  if (!snapshot) throw new Error("ChatGPT usage windows were not returned");

  return {
    kind: "ready",
    fetchedAt: snapshot.fetchedAt,
    snapshot: { ...snapshot, username: loaded.auth.username },
  };
}

async function loginChatGptAccount(session: UsageSession, pi: ExtensionAPI, ctx: any, provider: Provider) {
  // Preserve the current registration (including any rotated refresh token)
  // before native login replaces the provider's one credential.
  const current = await session.wait(importCurrentAuthIntoAccounts(session, ctx, provider));
  session.check();
  if (current === "api_key") return ctx.ui.notify(API_KEY_WARNING, "warning");
  ctx.ui.notify("Đang mở trình duyệt để login ChatGPT. Nếu muốn thêm account khác, hãy chọn đúng account trong browser hoặc logout ChatGPT trước.", "info");

  const manualInputController = new AbortController();
  const abortLogin = () => manualInputController.abort();
  session.lifetime.signal.addEventListener("abort", abortLogin, { once: true });

  try {
    const credential = await session.wait(loginProviderOauth(session, pi, ctx, provider, manualInputController));
    session.check();
    const account = accountFromCredential(credential, provider);
    if (!account) {
      ctx.ui.notify(`Không đọc được credential OAuth của ${provider}.`, "error");
      return;
    }

    await session.wait(upsertStoredAccount(account, true, provider));
    session.check();
    session.resetUsage();
    clearGlobalUsage();
    await session.wait(updateVisibility(session, ctx, true));
    session.check();
    ctx.ui.notify(`✓ Đã lưu ${provider}: ${accountDisplayName(account)}${ctx.model?.provider === provider ? "" : " · Chọn model bằng /model"}`, "info");
  } catch (error) {
    if (!session.lifetime.signal.aborted) ctx.ui.notify(`Login ChatGPT lỗi: ${errorMessage(error)}`, "error");
  } finally {
    session.lifetime.signal.removeEventListener("abort", abortLogin);
    manualInputController.abort();
    if (!session.lifetime.signal.aborted) ctx.ui?.setWidget(STATUS_ID, undefined);
  }
}

async function loginProviderOauth(
  session: UsageSession,
  pi: ExtensionAPI,
  ctx: any,
  provider: string,
  controller: AbortController,
): Promise<ProviderCredential | undefined> {
  const legacyStorage = ctx.modelRegistry?.authStorage;
  if (typeof legacyStorage?.login === "function") {
    await session.wait(legacyStorage.login(provider, {
      onAuth: (info: { url: string; instructions?: string }) => {
        if (!controller.signal.aborted) showAuthUrl(pi, ctx, info.url, info.instructions);
      },
      onDeviceCode: (info: { userCode: string; verificationUri: string }) => {
        if (!controller.signal.aborted) showDeviceCode(pi, ctx, info.userCode, info.verificationUri);
      },
      onPrompt: async (prompt: { message: string; placeholder?: string }) => {
        controller.signal.throwIfAborted();
        const value = await session.wait(ctx.ui.input(prompt.message, prompt.placeholder, { signal: controller.signal }));
        controller.signal.throwIfAborted();
        return value ?? "";
      },
      onManualCodeInput: async () => {
        controller.signal.throwIfAborted();
        const value = await session.wait(ctx.ui.input(
          "Paste redirect URL nếu browser callback không tự hoàn tất:",
          "http://localhost:1455/auth/callback?code=...&state=...",
          { signal: controller.signal },
        ));
        controller.signal.throwIfAborted();
        return value ?? "";
      },
      onSelect: async (prompt: { message: string; options: Array<{ id: string; label: string }> }) => {
        controller.signal.throwIfAborted();
        const labels = prompt.options.map((option) => option.label);
        const selected = await session.wait(ctx.ui.select(prompt.message, labels, { signal: controller.signal }));
        controller.signal.throwIfAborted();
        return prompt.options.find((option) => option.label === selected)?.id;
      },
      onProgress: (message: string) => {
        if (!controller.signal.aborted) ctx.ui.notify(message, "info");
      },
      signal: controller.signal,
    }));
    session.check();
    return readProviderCredential(ctx, provider);
  }

  const runtime = getModelRuntime(ctx);
  if (typeof runtime?.login !== "function") {
    throw new Error("Phiên bản Pi hiện tại không cung cấp API quản lý OAuth tương thích.");
  }

  // Match Pi's /login: direct OAuth requires the stable installation UUID.
  let getDeviceId: (() => string) | undefined;
  if (provider === "openai") {
    const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
    session.check();
    const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: false });
    const id = settings.getOrCreateDeviceId();
    await session.wait(settings.flush());
    session.check();
    getDeviceId = () => id;
  }
  return runtime.login(provider, "oauth", {
    signal: controller.signal,
    prompt: async (prompt: AuthPromptCompat) => {
      controller.signal.throwIfAborted();
      const signal = prompt.signal ? AbortSignal.any([prompt.signal, controller.signal]) : controller.signal;
      if (prompt.type === "select") {
        const options = prompt.options ?? [];
        const labels = options.map((option) => option.description
          ? `${option.label} — ${option.description}`
          : option.label);
        const selected = await session.wait<string | undefined>(ctx.ui.select(prompt.message, labels, { signal }));
        signal.throwIfAborted();
        const index = selected === undefined ? -1 : labels.indexOf(selected);
        if (index < 0) throw new Error("Đã huỷ đăng nhập ChatGPT.");
        return options[index].id;
      }

      const value = await session.wait(ctx.ui.input(prompt.message, prompt.placeholder, { signal }));
      signal.throwIfAborted();
      if (value === undefined) throw new Error("Đã huỷ đăng nhập ChatGPT.");
      return value;
    },
    notify: (event: AuthEventCompat) => {
      if (controller.signal.aborted) return;
      if (event.type === "auth_url") {
        showAuthUrl(pi, ctx, event.url, event.instructions);
      } else if (event.type === "device_code") {
        showDeviceCode(pi, ctx, event.userCode, event.verificationUri);
      } else if (event.type === "progress") {
        ctx.ui.notify(event.message, "info");
      } else {
        const links = event.links?.map((link) => link.label ? `${link.label}: ${link.url}` : link.url) ?? [];
        ctx.ui.setWidget(STATUS_ID, [ctx.ui.theme.fg("muted", event.message), ...links], {
          placement: "belowEditor",
        });
      }
    },
  }, { getDeviceId }) as Promise<ProviderCredential>;
}

function showAuthUrl(pi: ExtensionAPI, ctx: any, url: string, instructions?: string) {
  ctx.ui.setWidget(STATUS_ID, [
    ctx.ui.theme.fg("accent", "ChatGPT login"),
    ctx.ui.theme.fg("muted", instructions ?? "Mở URL sau để login:"),
    ctx.ui.theme.fg("dim", "Nếu Pi không tự bắt callback, paste full redirect URL/code ở prompt."),
    url,
  ], { placement: "belowEditor" });
  void pi.exec("xdg-open", [url], { timeout: 5_000 }).catch(() => undefined);
}

function showDeviceCode(pi: ExtensionAPI, ctx: any, userCode: string, verificationUri: string) {
  ctx.ui.setWidget(STATUS_ID, [
    ctx.ui.theme.fg("accent", "ChatGPT device login"),
    `${ctx.ui.theme.fg("muted", "Code:")} ${ctx.ui.theme.bold(userCode)}`,
    verificationUri,
  ], { placement: "belowEditor" });
  void pi.exec("xdg-open", [verificationUri], { timeout: 5_000 }).catch(() => undefined);
}

function getModelRuntime(ctx: any): any {
  // Pi 0.80.8+ keeps the mutable credential store on ModelRuntime while
  // extensions still receive the compatibility ModelRegistry facade.
  return ctx.modelRegistry?.runtime;
}

async function readProviderCredential(ctx: any, provider: string): Promise<ProviderCredential | undefined> {
  const legacyStorage = ctx.modelRegistry?.authStorage;
  if (typeof legacyStorage?.get === "function") {
    return legacyStorage.get(provider) as ProviderCredential | undefined;
  }

  const runtime = getModelRuntime(ctx);
  if (typeof runtime?.credentials?.read === "function") {
    return await runtime.credentials.read(provider) as ProviderCredential | undefined;
  }

  return (await readJson(piAuthPath()))[provider] as ProviderCredential | undefined;
}

async function writeProviderCredential(session: UsageSession, ctx: any, provider: string, credential: AuthRecord) {
  const legacyStorage = ctx.modelRegistry?.authStorage;
  if (typeof legacyStorage?.set === "function") {
    await session.wait(legacyStorage.set(provider, credential));
    session.check();
    return;
  }

  const runtime = getModelRuntime(ctx);
  if (typeof runtime?.credentials?.modify !== "function") {
    throw new Error("Phiên bản Pi hiện tại không cung cấp API đổi ChatGPT account tương thích.");
  }

  await session.wait(runtime.credentials.modify(provider, async () => credential));
  session.check();
  if (typeof runtime.refresh === "function") await session.wait(runtime.refresh({ allowNetwork: false }));
}

async function switchChatGptAccount(session: UsageSession, ctx: any) {
  const provider = accountProvider(ctx);
  const current = await session.wait(importCurrentAuthIntoAccounts(session, ctx, provider));
  session.check();
  if (current === "api_key") return ctx.ui.notify(API_KEY_WARNING, "warning");
  const { accounts } = await session.wait(loadAccountsStore(provider));
  session.check();
  if (!accounts.length) {
    ctx.ui.notify("Chưa có account " + provider + ". Dùng /chatgpt-login để thêm account.", "info");
    return;
  }
  if (accounts.length === 1 && current === accounts[0].accountId) {
    ctx.ui.notify("Chỉ có 1 account " + provider + ": " + accountDisplayName(accounts[0]), "info");
    return;
  }
  const index = (accounts.findIndex((account) => account.accountId === current) + 1) % accounts.length;
  await session.wait(activateStoredAccount(session, ctx, provider, accounts[index]));
  session.check();
  ctx.ui.notify(`↻ ${provider}: ${accountDisplayName(accounts[index])} (${index + 1}/${accounts.length})`, "info");
}

async function showChatGptAccounts(session: UsageSession, ctx: any) {
  const ui = ctx.ui;
  const lines: string[] = [];
  for (const provider of ["openai", "openai-codex"] as const) {
    const active = await session.wait(importCurrentAuthIntoAccounts(session, ctx, provider));
    session.check();
    const { accounts } = await session.wait(loadAccountsStore(provider));
    session.check();
    if (!accounts.length) continue;
    lines.push(ui.theme.fg("accent", ui.theme.bold(provider)));
    for (const account of accounts) {
      const selected = account.accountId === active;
      lines.push(ui.theme.fg(selected ? "success" : "muted", selected ? "● " : "○ ") + accountDisplayName(account));
    }
  }
  if (!lines.length) return ui.notify("Chưa có account. Dùng /chatgpt-login để thêm account.", "info");
  lines.push(ui.theme.fg("dim", "Chuyển/xoá theo provider của model: " + accountProvider(ctx)));
  ui.setWidget(STATUS_ID, lines, { placement: "belowEditor" });
  hideWidgetLater(session, ui);
}

async function deleteChatGptAccount(session: UsageSession, ctx: any) {
  const provider = accountProvider(ctx);
  const activeId = await session.wait(importCurrentAuthIntoAccounts(session, ctx, provider));
  session.check();
  const store = await session.wait(loadAccountsStore(provider));
  session.check();

  if (store.accounts.length === 0) {
    ctx.ui.notify("Chưa có account nào để xoá.", "info");
    return;
  }

  const allChoice = "Xoá tất cả accounts";
  const choices = [
    ...store.accounts.map((account, index) => {
      const marker = account.accountId === activeId ? "●" : "○";
      return `${marker} ${index + 1}. ${accountDisplayName(account)}`;
    }),
    allChoice,
  ];

  const chosen = await session.wait<string | undefined>(ctx.ui.select(`Chọn account ${provider} cần xoá:`, choices, { signal: session.lifetime.signal }));
  session.check();
  if (!chosen) return;

  const confirm = await session.wait(ctx.ui.select(
    chosen === allChoice ? `Xác nhận xoá tất cả accounts ${provider} đã lưu?` : `Xác nhận xoá ${chosen}?`,
    ["Không", "Có"],
    { signal: session.lifetime.signal },
  ));
  session.check();
  if (confirm !== "Có") return;

  if (chosen === allChoice) {
    await session.wait(clearStoredAccounts(provider));
    session.check();
    if (activeId !== "api_key") await session.wait(removeSubscription(session, ctx, provider));
    session.check();
    session.resetUsage();
    clearGlobalUsage();
    ctx.ui?.setStatus(STATUS_ID, undefined);
    ctx.ui?.setWidget(STATUS_ID, undefined);
    ctx.ui.notify("✓ Đã xoá tất cả accounts " + provider + ".", "info");
    return;
  }

  const selectedIndex = choices.indexOf(chosen);
  const selected = store.accounts[selectedIndex];
  if (!selected) return;

  const deletedWasActive = selected.accountId === activeId;
  const remaining = await session.wait(removeStoredAccount(selected.accountId, provider));
  session.check();

  if (deletedWasActive) {
    const next = remaining.accounts[0];
    if (next) {
      await session.wait(activateStoredAccount(session, ctx, provider, next));
      session.check();
      ctx.ui.notify(`✓ Đã xoá ${accountDisplayName(selected)}. Active account mới: ${accountDisplayName(next)}.`, "info");
    } else {
      await session.wait(removeSubscription(session, ctx, provider));
      session.check();
      session.resetUsage();
      clearGlobalUsage();
      ctx.ui.notify(`✓ Đã xoá ${accountDisplayName(selected)}. Không còn ChatGPT account nào đã lưu.`, "info");
    }
  } else {
    session.resetUsage();
    ctx.ui.notify(`✓ Đã xoá ${accountDisplayName(selected)}.`, "info");
  }
}

async function activateStoredAccount(session: UsageSession, ctx: any, provider: Provider, account: StoredChatGptAccount) {
  let fresh = account;
  if (provider === "openai") {
    if (account.expires <= Date.now() + REFRESH_SKEW_MS) {
      const oauth = getModelRuntime(ctx)?.getProvider?.(provider)?.auth?.oauth;
      if (!oauth?.refresh) throw new Error("Pi không hỗ trợ refresh OpenAI. Dùng /login openai.");
      const credential = await session.wait<AuthRecord>(oauth.refresh(account, session.lifetime.signal));
      session.check();
      if (credential.clientId !== account.clientId) throw new Error("OpenAI trả về client ID khác.");
      fresh = { ...account, ...credential };
      await session.wait(upsertStoredAccount(fresh, false, provider));
    }
  } else {
    fresh = await session.wait(ensureFreshStoredAccount(account));
  }
  session.check();
  await session.wait(writeProviderCredential(session, ctx, provider, {
    type: "oauth",
    access: fresh.access,
    refresh: fresh.refresh,
    expires: fresh.expires,
    ...(provider === "openai" ? { clientId: fresh.clientId, scopes: fresh.scopes }
      : { accountId: fresh.accountId, username: fresh.username }),
  }));
  session.check();
  await session.wait(markActiveAccount(fresh.accountId, provider));
  session.check();
  session.resetUsage();
  clearGlobalUsage();
  await session.wait(updateVisibility(session, ctx, true));
}

async function loadChatGptOauth(): Promise<LoadedAuth | undefined> {
  const piStore = await readJson(piAuthPath());
  const piRaw = piStore["openai-codex"];
  const piAuth = normalizeAuth(piRaw, "openai-codex");
  if (piAuth) return ensureFreshAuth(piAuth, "pi", "openai-codex", piAuthPath());

  const chatGptRaw = piStore["chatgpt"];
  const chatGptAuth = normalizeAuth(chatGptRaw, "chatgpt");
  if (chatGptAuth) return ensureFreshAuth(chatGptAuth, "pi", "chatgpt", piAuthPath());

  // Fallback hữu ích nếu user đã login ChatGPT trong OpenCode plugin trước đó.
  const openCodeStore = await readJson(openCodeAuthPath());
  const openCodeAuth = normalizeAuth(openCodeStore.openai, "openai");
  if (openCodeAuth) return ensureFreshAuth(openCodeAuth, "opencode", "openai", openCodeAuthPath());

  return undefined;
}

function normalizeAuth(raw: unknown, providerKey: string): LoadedAuth | undefined {
  if (!raw || typeof raw !== "object") return;
  const value = raw as Partial<AuthRecord> & { type?: string };
  if (value.type !== "oauth" || !value.access || !value.refresh) return;

  return {
    source: providerKey === "openai" ? "opencode" : "pi",
    providerKey,
    auth: {
      type: "oauth",
      access: value.access,
      refresh: value.refresh,
      expires: typeof value.expires === "number" ? value.expires : 0,
      accountId: value.accountId || extractAccountId(value.access),
      username: value.username || extractUsername(value.access),
    },
  };
}

async function ensureFreshAuth(
  loaded: LoadedAuth,
  source: LoadedAuth["source"],
  providerKey: string,
  storePath: string,
): Promise<LoadedAuth> {
  loaded.source = source;
  loaded.providerKey = providerKey;

  if (loaded.auth.expires > Date.now() + REFRESH_SKEW_MS) return loaded;

  const refreshed = await refreshAccessToken(loaded.auth.refresh);
  const next: AuthRecord = {
    type: "oauth",
    access: refreshed.access,
    refresh: refreshed.refresh,
    expires: refreshed.expires,
    accountId: refreshed.accountId || loaded.auth.accountId,
    username: extractUsername(refreshed.access) || loaded.auth.username,
  };

  await mergeJsonLocked(storePath, { [providerKey]: { ...next } });

  if (providerKey !== "openai" && next.accountId) {
    await upsertStoredAccount(toStoredAccount(next), false, "openai-codex");
  }

  return { source, providerKey, auth: next };
}

function accountFromCredential(credential: ProviderCredential | undefined, provider: Provider): StoredChatGptAccount | undefined {
  if (!credential || credential.type !== "oauth" || !credential.access || !credential.refresh) return;
  // Direct grants can be opaque. The issued client ID is stable across refreshes;
  // never display the ID or derive a label from the access/refresh token.
  if (provider === "openai" && !credential.clientId) return;
  const accountId = provider === "openai"
    ? createHash("sha256").update(credential.clientId!).digest("hex")
    : credential.accountId || extractAccountId(credential.access);
  if (!accountId) return;
  return toStoredAccount({
    type: "oauth",
    ...(provider === "openai" ? { clientId: credential.clientId, scopes: credential.scopes } : {}),
    access: credential.access,
    refresh: credential.refresh,
    expires: typeof credential.expires === "number" ? credential.expires : 0,
    accountId,
    username: credential.username || extractUsername(credential.access),
  });
}

function toStoredAccount(auth: AuthRecord): StoredChatGptAccount {
  const accountId = auth.accountId || extractAccountId(auth.access) || "unknown";
  return {
    ...auth,
    accountId,
    username: auth.username || extractUsername(auth.access),
    addedAt: Date.now(),
    lastUsedAt: Date.now(),
  };
}

async function importCurrentAuthIntoAccounts(session: UsageSession, ctx: any, provider: Provider) {
  const credential = await session.wait(readProviderCredential(ctx, provider));
  session.check();
  if (credential && credential.type !== "oauth") return "api_key";
  const current = accountFromCredential(credential, provider);
  if (current) await session.wait(upsertStoredAccount(current, true, provider));
  return current?.accountId;
}

async function upsertStoredAccount(account: StoredChatGptAccount, makeActive: boolean, provider: Provider) {
  await updateAccountsStoreLocked(provider, (store) => {
    const index = store.accounts.findIndex((item) => item.accountId === account.accountId);
    const previous = index >= 0 ? store.accounts[index] : undefined;
    const next: StoredChatGptAccount = {
      ...previous,
      ...account,
      addedAt: previous?.addedAt ?? account.addedAt ?? Date.now(),
      lastUsedAt: makeActive ? Date.now() : previous?.lastUsedAt,
    };

    if (index >= 0) store.accounts[index] = next;
    else store.accounts.push(next);
    if (makeActive) store.activeAccountId = next.accountId;
  });
}

async function markActiveAccount(accountId: string, provider: Provider) {
  await updateAccountsStoreLocked(provider, (store) => {
    store.activeAccountId = accountId;
    const account = store.accounts.find((item) => item.accountId === accountId);
    if (account) account.lastUsedAt = Date.now();
  });
}

async function removeStoredAccount(accountId: string, provider: Provider): Promise<StoredAccountsFile> {
  let nextStore: StoredAccountsFile = { accounts: [] };
  await updateAccountsStoreLocked(provider, (store) => {
    store.accounts = store.accounts.filter((item) => item.accountId !== accountId);
    if (store.activeAccountId === accountId) store.activeAccountId = store.accounts[0]?.accountId;
    nextStore = {
      activeAccountId: store.activeAccountId,
      accounts: [...store.accounts],
    };
  });
  return nextStore;
}

async function clearStoredAccounts(provider: Provider) {
  await updateAccountsStoreLocked(provider, (store) => {
    store.activeAccountId = undefined;
    store.accounts = [];
  });
}

async function removeSubscription(session: UsageSession, ctx: any, provider: Provider) {
  await session.wait(removeProviderCredential(session, ctx, provider));
  session.check();
  if (provider === "openai-codex") await session.wait(removeProviderCredential(session, ctx, "chatgpt"));
}

async function removeProviderCredential(session: UsageSession, ctx: any, provider: string) {
  const legacyStorage = ctx.modelRegistry?.authStorage;
  if (legacyStorage) {
    if (typeof legacyStorage.remove === "function") await session.wait(legacyStorage.remove(provider));
    else if (typeof legacyStorage.logout === "function") await session.wait(legacyStorage.logout(provider));
    return;
  }

  const runtime = getModelRuntime(ctx);
  if (typeof runtime?.credentials?.delete !== "function") return;
  await session.wait(runtime.credentials.delete(provider));
  session.check();
  if (typeof runtime.refresh === "function") await session.wait(runtime.refresh({ allowNetwork: false }));
}

async function ensureFreshStoredAccount(account: StoredChatGptAccount): Promise<StoredChatGptAccount> {
  if (account.expires > Date.now() + REFRESH_SKEW_MS) return account;

  const refreshed = await refreshAccessToken(account.refresh);
  const next: StoredChatGptAccount = {
    ...account,
    access: refreshed.access,
    refresh: refreshed.refresh,
    expires: refreshed.expires,
    accountId: refreshed.accountId || account.accountId,
    username: extractUsername(refreshed.access) || account.username,
    lastUsedAt: Date.now(),
  };
  await upsertStoredAccount(next, true, "openai-codex");
  return next;
}

async function loadAccountsStore(provider: Provider): Promise<StoredAccountsFile> {
  const raw = await readJson(accountsPath(provider));
  const accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  return {
    activeAccountId: typeof raw.activeAccountId === "string" ? raw.activeAccountId : undefined,
    accounts: accounts
      .map((item) => accountFromStoredValue(item, provider))
      .filter((item): item is StoredChatGptAccount => Boolean(item)),
  };
}

function accountFromStoredValue(value: unknown, provider: Provider): StoredChatGptAccount | undefined {
  if (!value || typeof value !== "object") return;
  const item = value as Partial<StoredChatGptAccount>;
  if ((provider === "openai") !== Boolean(item.clientId)) return;
  if (item.type !== "oauth" || !item.access || !item.refresh || !item.accountId) return;
  return {
    type: "oauth",
    clientId: item.clientId,
    scopes: item.scopes,
    access: item.access,
    refresh: item.refresh,
    expires: typeof item.expires === "number" ? item.expires : 0,
    accountId: item.accountId,
    username: item.username || extractUsername(item.access),
    label: item.label,
    linkedCodexId: typeof item.linkedCodexId === "string" ? item.linkedCodexId : undefined,
    addedAt: typeof item.addedAt === "number" ? item.addedAt : Date.now(),
    lastUsedAt: typeof item.lastUsedAt === "number" ? item.lastUsedAt : undefined,
  };
}

async function updateAccountsStoreLocked(provider: Provider, mutator: (store: StoredAccountsFile) => void) {
  const file = accountsPath(provider);
  await withFileLock(file, async () => {
    const store = await loadAccountsStore(provider);
    mutator(store);
    await fs.writeFile(file, JSON.stringify(store, null, 2), { mode: 0o600 });
    await fs.chmod(file, 0o600).catch(() => undefined);
  });
}

function accountDisplayName(account: StoredChatGptAccount) {
  return account.label || account.username || (account.clientId ? "GPT-" + account.accountId.slice(0, 6) : account.accountId);
}

async function refreshAccessToken(refreshToken: string): Promise<Omit<AuthRecord, "type" | "username">> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }).toString(),
  });

  if (!response.ok) {
    throw new Error(`token refresh failed: ${response.status}`);
  }

  const json = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  if (!json.access_token || !json.refresh_token || typeof json.expires_in !== "number") {
    throw new Error("token refresh response missing access_token/refresh_token/expires_in");
  }

  const accountId = extractAccountId(json.access_token);
  if (!accountId) throw new Error("failed to extract ChatGPT account id from refreshed token");

  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  };
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function mergeJsonLocked(file: string, patch: Record<string, unknown>) {
  await withFileLock(file, async () => {
    const current = await readJson(file);
    await fs.writeFile(file, JSON.stringify({ ...current, ...patch }, null, 2), { mode: 0o600 });
    await fs.chmod(file, 0o600).catch(() => undefined);
  });
}

async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${file}.lock`;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });

  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(String(process.pid));
      break;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      await removeStaleLock(lockPath, 30_000);
      await sleep(50);
    }
  }

  if (!handle) throw new Error(`Timed out acquiring lock: ${lockPath}`);

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => undefined);
    await fs.unlink(lockPath).catch(() => undefined);
  }
}

async function removeStaleLock(lockPath: string, staleMs: number) {
  try {
    const stat = await fs.stat(lockPath);
    if (Date.now() - stat.mtimeMs > staleMs) await fs.unlink(lockPath);
  } catch {
    // Lock disappeared or cannot be inspected; retry loop will handle it.
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function piAuthPath() {
  return path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "auth.json");
}

function accountsPath(provider: Provider) {
  const filename = provider === "openai" ? "chatgpt-openai-accounts.json" : "chatgpt-usage-accounts.json";
  return path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), filename);
}

function openCodeAuthPath() {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode", "auth.json");
}

function parseJwtClaims(token: string | undefined): JwtClaims | undefined {
  if (!token) return;
  const parts = token.split(".");
  if (parts.length !== 3) return;

  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as JwtClaims;
  } catch {
    return;
  }
}

function extractAccountId(token: string | undefined) {
  const claims = parseJwtClaims(token);
  return (
    claims?.chatgpt_account_id ||
    claims?.["https://api.openai.com/auth"]?.chatgpt_account_id ||
    claims?.organizations?.[0]?.id
  );
}

function extractUsername(token: string | undefined) {
  const claims = parseJwtClaims(token);
  return (
    claims?.preferred_username ||
    claims?.email ||
    claims?.["https://api.openai.com/profile"]?.email ||
    claims?.name ||
    claims?.nickname
  );
}

function normalizeUsage(payload: RawUsagePayload): UsageSnapshot | undefined {
  const rateLimit = payload?.rate_limit;
  const fiveHour = normalizeWindow(rateLimit?.primary_window ?? undefined, "5h");
  const weekly = normalizeWindow(rateLimit?.secondary_window ?? undefined, "weekly");
  if (!fiveHour && !weekly) return;

  return {
    fetchedAt: Date.now(),
    plan: formatPlanLabel(payload?.plan_type),
    fiveHour,
    weekly,
  };
}

function normalizeWindow(window: RawWindow | undefined, fallback: string): UsageWindow | undefined {
  if (!window || typeof window !== "object") return;
  const used = typeof window.used_percent === "number" ? clampPercent(window.used_percent) : undefined;
  if (used === undefined) return;

  const seconds = typeof window.limit_window_seconds === "number" ? window.limit_window_seconds : undefined;
  const resetAt = typeof window.reset_at === "number" ? window.reset_at : undefined;

  return {
    label: formatWindowLabel(seconds, fallback),
    used,
    remaining: clampPercent(100 - used),
    resetAt,
  };
}

function getSnapshot(state: UsageState): UsageSnapshot | undefined {
  return "snapshot" in state ? state.snapshot : undefined;
}

function setGlobalUsage(snapshot: UsageSnapshot, stale = false) {
  (globalThis as any)[GLOBAL_USAGE_KEY] = {
    username: snapshot.username,
    fiveHour: snapshot.fiveHour,
    weekly: snapshot.weekly,
    stale,
    updatedAt: snapshot.fetchedAt,
  } satisfies GlobalUsageStatus;
}

function clearGlobalUsage() {
  delete (globalThis as any)[GLOBAL_USAGE_KEY];
}

function renderDetails(t: any, state: UsageState): string[] {
  const border = t.fg("borderAccent", "─".repeat(44));
  const lines = [border, t.fg("accent", t.bold("ChatGPT Plus/Pro usage"))];

  if (state.kind === "disabled") {
    lines.push(t.fg("muted", state.message));
    lines.push(border);
    return lines;
  }

  const snapshot = getSnapshot(state);
  if (state.kind === "error" && !snapshot) {
    lines.push(t.fg("error", state.message));
    lines.push(border);
    return lines;
  }


  if (!snapshot) {
    lines.push(t.fg("muted", "Loading…"));
    lines.push(border);
    return lines;
  }

  lines.push(`${t.fg("muted", "Plan:")} ${snapshot.plan}`);
  if (snapshot.username) lines.push(`${t.fg("muted", "User:")} ${snapshot.username}`);
  if (snapshot.fiveHour) lines.push(...formatWindowDetails(t, snapshot.fiveHour));
  if (snapshot.weekly) lines.push(...formatWindowDetails(t, snapshot.weekly));
  lines.push(`${t.fg("muted", "Updated:")} ${formatTimestamp(snapshot.fetchedAt)}`);
  if (state.kind === "error") lines.push(t.fg("warning", `Đang hiện cache. Refresh lỗi: ${state.message}`));
  lines.push(border);
  return lines;
}

function formatWindowDetails(t: any, window: UsageWindow) {
  return [
    `${t.fg("muted", `${window.label} usage:`)} ${window.used}% used (${window.remaining}% left)`,
    `${t.fg("muted", `${window.label} reset:`)} ${formatReset(window.resetAt, true)}`,
  ];
}

function clampPercent(value: number) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatWindowLabel(seconds: number | undefined, fallback: string) {
  if (!seconds || seconds <= 0) return fallback;
  if (seconds === 5 * 60 * 60) return "5h";
  if (seconds === 7 * 24 * 60 * 60) return "weekly";

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function formatPlanLabel(value: string | null | undefined) {
  if (!value) return "ChatGPT";
  if (value === "prolite") return "Pro Lite";
  return value
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function compactUsername(value: string | undefined, max = 14) {
  if (!value) return;
  const base = value.includes("@") ? value.split("@")[0] : value.trim().split(/\s+/)[0];
  if (!base) return;
  if (base.length <= max) return base;
  return `${base.slice(0, max - 1)}…`;
}

function formatReset(resetAt: number | undefined, verbose = false) {
  if (!resetAt) return verbose ? "unknown" : "?";
  const delta = resetAt * 1000 - Date.now();
  if (delta <= 0) return verbose ? "soon" : "soon";
  return verbose ? `in ${formatDuration(delta)}` : formatDuration(delta);
}

function formatDuration(ms: number) {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours}h${minutes}m` : `${hours}h`;

  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d${restHours}h` : `${days}d`;
}

function formatTimestamp(value: number) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  return String(error);
}
