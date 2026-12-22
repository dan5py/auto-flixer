import PostalMime, { addressParser } from "postal-mime";
import type {
  Browser,
  BrowserWorker,
  HTTPRequest,
  Page,
} from "@cloudflare/puppeteer";
import puppeteer from "@cloudflare/puppeteer";

const NETFLIX_SENDER_PATTERN = /^(.*\.)?netflix\.com$/i;
const NETFLIX_HOST_ALLOWLIST = /^([a-z0-9-]+\.)*netflix\.com$/i;
export const LOCAL_HOST_ALLOWLIST =
  /^(([a-z0-9-]+\.)*netflix\.com|127\.0\.0\.1)$/i;
const CONFIRM_PATH_PREFIX = "/account/update-primary-location";
// Current page (December 2026) first, then the older one.
const NETFLIX_CONFIRM_SELECTOR =
  'button[data-uia="update-household-confirm-cta"], button[data-uia="set-primary-location-action"]';
const INVALID_TOKEN_SELECTOR = 'div[data-uia="upl-invalid-token"]';
const LOGIN_SELECTOR =
  'input[name="userLoginId"], [data-uia="login-field"], [data-uia="login-page-container"]';
const LINK_HREF_REGEX = /href=["']([^"']+)["']/gi;
/** Shared budget for loading the page and waiting for a known element. */
const PAGE_READY_TIMEOUT_MS = 30_000;
const DIAGNOSTICS_TIMEOUT_MS = 5000;
const BODY_SNIPPET_LENGTH = 600;
/** Overall budget for clicking and getting an answer. */
const CONFIRM_TIMEOUT_MS = 30_000;
/** Click again only after this long with no reaction and no request running. */
const CLICK_RETRY_AFTER_MS = 5000;
const CLICK_POLL_MS = 250;

export interface Env {
  BROWSER: BrowserWorker;
  FORWARD_TO: string;
  /**
   * The environment the Worker is running in.
   * @default "production"
   */
  ENVIRONMENT: "local" | "production";
}

interface IncomingEmail {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<void>;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export function isAllowedSender(from: string): boolean {
  const domain = from.split("@").pop();
  return domain !== undefined && NETFLIX_SENDER_PATTERN.test(domain);
}

export function parseHeaderAddress(header: string | null): string {
  if (!header) {
    return "";
  }
  const [first] = addressParser(header, { flatten: true });
  return first?.address ?? "";
}

export function isAllowedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return NETFLIX_HOST_ALLOWLIST.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function isConfirmationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      NETFLIX_HOST_ALLOWLIST.test(parsed.hostname) &&
      parsed.pathname.startsWith(CONFIRM_PATH_PREFIX)
    );
  } catch {
    return false;
  }
}

export function extractConfirmationLinks(
  html: string,
  hostPattern: RegExp = NETFLIX_HOST_ALLOWLIST,
): string[] {
  const links: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = LINK_HREF_REGEX.exec(html)) !== null) {
    // Attribute values are HTML-encoded, so "&" between params arrives as "&amp;".
    const href = match[1]?.replace(/&(?:amp|#38|#x26);/gi, "&");
    if (href) {
      try {
        const parsed = new URL(href);
        if (
          hostPattern.test(parsed.hostname) &&
          parsed.pathname.startsWith(CONFIRM_PATH_PREFIX)
        ) {
          links.push(href);
        }
      } catch {
        /* skip invalid URLs */
      }
    }
  }

  LINK_HREF_REGEX.lastIndex = 0;
  return links;
}

export function getElapsedSecondsSinceEmailDate(
  emailDateHeader: string | null,
  nowMs: number,
): number | null {
  if (!emailDateHeader) {
    return null;
  }

  const emailDateMs = Date.parse(emailDateHeader);
  if (Number.isNaN(emailDateMs)) {
    return null;
  }

  return Math.max(0, (nowMs - emailDateMs) / 1000);
}

export type PageState =
  | "confirm"
  | "invalid-token"
  | "login"
  | "blocked"
  | "http-error"
  | "unknown";

export interface PageSnapshot {
  url: string;
  status: number | null;
  hasConfirmButton: boolean;
  hasInvalidToken: boolean;
  hasLoginForm: boolean;
}

export function classifyPage(page: PageSnapshot): PageState {
  if (page.hasInvalidToken) {
    return "invalid-token";
  }
  if (page.hasConfirmButton) {
    return "confirm";
  }

  let pathname = "";
  try {
    pathname = new URL(page.url).pathname;
  } catch {
    /* about:blank and similar */
  }
  // Netflix prefixes the path with a locale, e.g. /sk/login or /sk-en/login.
  if (page.hasLoginForm || /^(\/[a-z]{2}(-[a-z]{2})?)?\/login\b/i.test(pathname)) {
    return "login";
  }
  if (page.status !== null && [401, 403, 421, 429, 451].includes(page.status)) {
    return "blocked";
  }
  if (page.status !== null && page.status >= 400) {
    return "http-error";
  }
  return "unknown";
}

/** Keeps the path and parameter names but hides values: they hold live tokens. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const names = [...new Set(parsed.searchParams.keys())];
    const query = names.map((name) => `${name}=***`).join("&");
    const origin = parsed.origin === "null" ? parsed.protocol : parsed.origin;
    return `${origin}${parsed.pathname}${query ? `?${query}` : ""}`;
  } catch {
    return "(invalid url)";
  }
}

export function toSnippet(text: string): string {
  return text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "***@***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, BODY_SNIPPET_LENGTH);
}

async function readPage(page: Page, status: number | null) {
  const has = async (selector: string) => (await page.$(selector)) !== null;
  const snapshot: PageSnapshot = {
    url: page.url(),
    status,
    hasConfirmButton: await has(NETFLIX_CONFIRM_SELECTOR),
    hasInvalidToken: await has(INVALID_TOKEN_SELECTOR),
    hasLoginForm: await has(LOGIN_SELECTOR),
  };
  const content = await page.evaluate(() => ({
    title: document.title,
    text: document.body?.innerText ?? "",
    html: document.body?.innerHTML ?? "",
    // Shows the new names if Netflix renames the attributes we look for.
    dataUia: [...document.querySelectorAll("[data-uia]")]
      .slice(0, 40)
      .map((el) => `${el.tagName.toLowerCase()}:${el.getAttribute("data-uia")}`),
  }));
  return { snapshot, content };
}

async function logPageDiagnostics(
  page: Page,
  status: number | null,
  log: (message: string) => void = console.error,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { snapshot, content } = await Promise.race([
      readPage(page, status),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("page did not respond")),
          DIAGNOSTICS_TIMEOUT_MS,
        );
      }),
    ]);
    log(
      `Page diagnostics: ${JSON.stringify({
        state: classifyPage(snapshot),
        status,
        url: redactUrl(snapshot.url),
        title: content.title,
        dataUia: content.dataUia,
        bodySnippet: toSnippet(content.text),
        // Only the size: the markup can embed account data and tokens.
        htmlLength: content.html.length,
      })}`,
    );
  } catch (error) {
    log(
      `Page diagnostics unavailable: ${error} (status ${status}, url ${redactUrl(page.url())})`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function launchBrowser(env: Env): Promise<Browser> {
  const browser = puppeteer.launch(env.BROWSER);
  // Avoid an unhandled rejection if the launch fails before it is awaited.
  browser.catch(() => {});
  return browser;
}

async function closeBrowser(browser: Promise<Browser>): Promise<void> {
  try {
    await (await browser).close();
  } catch {
    /* launch failed or already closed */
  }
}

/** Requests that may carry the confirmation: page navigations and non-GET calls. */
function trackSubmissions(page: Page): Set<HTTPRequest> {
  const pending = new Set<HTTPRequest>();
  page.on("request", (request) => {
    const isPageNavigation =
      request.isNavigationRequest() && request.frame() === page.mainFrame();
    if (isPageNavigation || request.method() !== "GET") {
      pending.add(request);
    }
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  return pending;
}

/** Returns null when the page is navigating and cannot tell. */
async function isConfirmButtonVisible(page: Page): Promise<boolean | null> {
  try {
    const button = await page.$(NETFLIX_CONFIRM_SELECTOR);
    return button !== null && (await button.isVisible());
  } catch {
    return null;
  }
}

/**
 * The button can be visible before the page's scripts handle clicks, so click
 * again if nothing happens. Never while a request is running: a second submit
 * would abort the first one. Returns once the button is gone after a delivered
 * click, which also keeps the browser open until the request has been answered.
 */
async function clickUntilGone(page: Page): Promise<void> {
  const pending = trackSubmissions(page);
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  let lastError: unknown;
  let clicked = false;

  while (Date.now() < deadline) {
    try {
      // Looked up every time: a re-render replaces the element.
      const button = await page.waitForSelector(NETFLIX_CONFIRM_SELECTOR, {
        visible: true,
        timeout: CLICK_RETRY_AFTER_MS,
      });
      if (button) {
        await button.click();
        clicked = true;
      }
    } catch (error) {
      lastError = error;
    }
    // A hidden button also counts as gone, so that proves nothing before a click.
    if (!clicked) {
      await sleep(CLICK_POLL_MS);
      continue;
    }

    let idleSince = Date.now();
    while (
      Date.now() < deadline &&
      Date.now() - idleSince < CLICK_RETRY_AFTER_MS
    ) {
      await sleep(CLICK_POLL_MS);
      // Read first: the check below can block until a navigation finishes.
      const wasBusy = pending.size > 0;
      const visible = await isConfirmButtonVisible(page);
      if (visible === false) {
        return;
      }
      if (visible === null || wasBusy || pending.size > 0) {
        idleSince = Date.now();
      }
    }
  }

  if (!clicked) {
    throw new Error(`Confirm button could not be clicked (${lastError})`);
  }
  throw new Error(
    `Confirm button still on the page ${CONFIRM_TIMEOUT_MS / 1000}s after the first click, the confirmation may not have gone through (${pending.size} requests still running)`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function clickConfirmLink(
  browserPromise: Promise<Browser>,
  url: string,
  emailDateHeader: string | null,
): Promise<void> {
  let page: Page | null = null;
  let status: number | null = null;
  try {
    const browser = await browserPromise;
    page = await browser.newPage();
    // Tracked by event so the status is known even if goto() times out.
    page.on("response", (response) => {
      const request = response.request();
      if (
        request.isNavigationRequest() &&
        request.frame() === page?.mainFrame()
      ) {
        status = response.status();
      }
    });

    const deadline = Date.now() + PAGE_READY_TIMEOUT_MS;
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: PAGE_READY_TIMEOUT_MS,
    });

    const element = await page.waitForSelector(
      `${NETFLIX_CONFIRM_SELECTOR}, ${INVALID_TOKEN_SELECTOR}, ${LOGIN_SELECTOR}`,
      // A timeout of 0 would mean "wait forever".
      { visible: true, timeout: Math.max(1, deadline - Date.now()) },
    );
    if (!element) {
      throw new Error("Confirmation page did not render");
    }

    const isInvalidToken = await element.evaluate(
      (el, selector) => el.matches(selector),
      INVALID_TOKEN_SELECTOR,
    );
    if (isInvalidToken) {
      console.log(`Token is invalid or expired — skipping`);
      return;
    }

    const isLogin = await element.evaluate(
      (el, selector) => el.matches(selector),
      LOGIN_SELECTOR,
    );
    if (isLogin) {
      throw new Error("Netflix asks for a sign-in, confirm this one manually");
    }

    await clickUntilGone(page);

    const elapsedSeconds = getElapsedSecondsSinceEmailDate(
      emailDateHeader,
      Date.now(),
    );
    console.log(
      `✅ Confirmation clicked successfully${
        elapsedSeconds !== null ? ` (took ${elapsedSeconds.toFixed(1)}s)` : ""
      }`,
    );
    // The button is also gone if Netflix shows an error, so record the result.
    await logPageDiagnostics(page, status, console.log);
  } catch (error) {
    console.error(`Error clicking confirmation link: ${error}`);
    if (page) {
      await logPageDiagnostics(page, status);
    }
  } finally {
    await closeBrowser(browserPromise);
  }
}

function hostAllowlistForEnv(env: Env): RegExp {
  if (env.ENVIRONMENT === "local") {
    return LOCAL_HOST_ALLOWLIST;
  }

  return NETFLIX_HOST_ALLOWLIST;
}

function findConfirmationUrl(
  env: Env,
  html: string | undefined,
): string | null {
  if (!html) {
    return null;
  }

  const [confirmUrl] = extractConfirmationLinks(html, hostAllowlistForEnv(env));
  if (!confirmUrl) {
    console.log("No Netflix confirmation links found — skipping");
    return null;
  }

  console.log(`Found confirmation link`);
  return confirmUrl;
}

export default {
  async email(
    message: IncomingEmail,
    env: Env,
    ctx: WorkerExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(message.forward(env.FORWARD_TO));

    // Start the browser while parsing. The parsed sender is still checked below.
    let earlyBrowser = isAllowedSender(
      parseHeaderAddress(message.headers.get("From")),
    )
      ? launchBrowser(env)
      : null;

    try {
      const parsed = await PostalMime.parse(message.raw);
      if (!isAllowedSender(parsed.from?.address ?? "")) {
        return;
      }

      // Same Message-ID twice = the same email delivered again (forwarding loop),
      // different IDs = Netflix sent separate emails.
      console.log(
        `Netflix email: ${JSON.stringify({
          subject: parsed.subject,
          messageId: parsed.messageId,
          date: parsed.date,
          rawSize: message.rawSize,
        })}`,
      );

      const confirmUrl = findConfirmationUrl(env, parsed.html);
      if (!confirmUrl) {
        return;
      }

      const browser = earlyBrowser ?? launchBrowser(env);
      earlyBrowser = null;
      // Awaited, not waitUntil(): that is cancelled 30s after the handler ends,
      // which could cut off the click or the diagnostics.
      await clickConfirmLink(browser, confirmUrl, message.headers.get("Date"));
    } finally {
      if (earlyBrowser) {
        ctx.waitUntil(closeBrowser(earlyBrowser));
      }
    }
  },
};
