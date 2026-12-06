/* global process, URL, fetch, indexedDB, AbortSignal */
// Signed-in UI gate on the deployed Vercel preview (real Firebase, real login
// form). OpenPaint has no server API routes: cloud data is guarded by
// Firestore/Storage rules, so those are probed directly with the browser
// session's ID token. Test titles start with "signed-in:" or "signed-out:";
// the workflow counts passed "signed-in:" tests. Never skips: missing E2E_*
// secrets, a failed sign-in or any 5xx fail the run. Secrets are never logged,
// so assertions compare them to booleans instead of embedding them in messages.
import { test, expect } from "@playwright/test";

const base = (process.env.PREVIEW_URL || "").replace(/\/$/, "");
const email = process.env.E2E_EMAIL?.trim() || "";
const password = process.env.E2E_PASSWORD || "";
const OTHER_UID = "preview-smoke-other-user";
const MISSING_OBJECT = "projects/preview-smoke-missing/thumbnail.png";

test.describe.configure({ mode: "serial" });

const serverErrors = [];
const session = { uid: "", idToken: "", projectId: "", bucket: "", uiProjectCount: -1 };
let signedOut;
let signedIn;

function trackServerErrors(page) {
  page.on("response", (res) => {
    if (res.status() >= 500) {
      const u = new URL(res.url());
      serverErrors.push(`HTTP ${res.status()} ${res.request().method()} ${u.origin}${u.pathname}`);
    }
  });
}

function trackFirestoreProject(page) {
  page.on("request", (req) => {
    if (session.projectId || !req.url().includes("firestore.googleapis.com")) return;
    const m = decodeURIComponent(req.url()).match(/projects\/([^/&]+)\/databases/);
    if (m) session.projectId = m[1];
  });
}

async function newPage(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  trackServerErrors(page);
  trackFirestoreProject(page);
  return page;
}

// The Firebase JS SDK's persisted user record (IndexedDB), or null.
async function persistedUser(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open("firebaseLocalStorageDb");
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("firebaseLocalStorage")) return resolve(null);
      const all = db.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
      all.onsuccess = () => {
        const rec = all.result.find((x) => String(x?.fbase_key || "").startsWith("firebase:authUser:"));
        resolve(rec?.value?.uid ? { uid: rec.value.uid, idToken: rec.value.stsTokenManager?.accessToken || "" } : null);
      };
      all.onerror = () => resolve(null);
    };
  })).catch(() => null);
}

async function storageBucketFromBundle() {
  const html = await (await fetch(base + "/", { signal: AbortSignal.timeout(30_000) })).text();
  for (const src of new Set(html.match(/\/_next\/static\/[^"']+\.js/g) || [])) {
    const js = await (await fetch(base + src, { signal: AbortSignal.timeout(30_000) })).text();
    const m = js.match(/storageBucket:\s*"([^"]+)"/);
    if (m) return m[1];
  }
  return "";
}

async function api(url, { method = "GET", body, auth } = {}) {
  const headers = {};
  if (auth) headers.authorization = auth;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (res.status >= 500) serverErrors.push(`HTTP ${res.status} ${method} ${new URL(url).origin}${new URL(url).pathname}`);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, json };
}

const runQueryUrl = () =>
  `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents:runQuery`;
const ownProjectsQuery = (uid) => ({
  structuredQuery: {
    from: [{ collectionId: "projects" }],
    where: { fieldFilter: { field: { fieldPath: "userId" }, op: "EQUAL", value: { stringValue: uid } } },
    orderBy: [{ field: { fieldPath: "modifiedAt" }, direction: "DESCENDING" }],
  },
});
const storageObjectUrl = (uid) =>
  `https://firebasestorage.googleapis.com/v0/b/${session.bucket}/o/${encodeURIComponent(`users/${uid}/${MISSING_OBJECT}`)}`;

// The toolbar account menu button carries the signed-in email as its title.
async function showsAccountMenu(page) {
  await expect(page.locator('header button[title="Save to cloud (Ctrl+S)"]')).toBeVisible({ timeout: 30_000 });
  const titles = await page.locator("header button[title]").evaluateAll((els) => els.map((el) => el.title));
  return titles.some((t) => t.toLowerCase() === email.toLowerCase());
}
const projectsDialog = (page) => page.getByRole("dialog", { name: "Your Projects" });
const projectsSummary = /^(\d+ projects?|No projects yet\. Create your first one!)$/;

test.beforeAll(async ({ browser }) => {
  const missing = ["E2E_EMAIL", "E2E_PASSWORD"].filter((k) => !process.env[k]?.trim());
  expect(missing, "required E2E secrets are missing (set them as GitHub Actions repo secrets)").toEqual([]);
  expect(base, "PREVIEW_URL is not set").not.toBe("");
  session.bucket = await storageBucketFromBundle();
  expect(session.bucket, "Firebase storageBucket not found in the preview bundle").not.toBe("");
  signedOut = await newPage(browser);
  signedIn = await newPage(browser);
});

test.afterEach(() => {
  expect(serverErrors, "5xx responses").toEqual([]);
});

test.afterAll(async () => {
  await signedOut?.context().close();
  await signedIn?.context().close();
});

test("signed-out: editor shows the guest sign-in prompt and no account UI", async () => {
  const page = signedOut;
  await page.goto(base + "/");
  await expect(page.getByRole("region", { name: "Cloud save notice" })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("header").getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.locator('header button[title="Save locally as JSON (Ctrl+S)"]')).toBeVisible();
  await expect(projectsDialog(page)).toBeHidden();
  expect(await persistedUser(page), "no Firebase user while signed out").toBeNull();
});

test("signed-out: Cloud projects is blocked behind the sign-in dialog", async () => {
  const page = signedOut;
  await page.getByRole("region", { name: "Cloud save notice" }).getByRole("button", { name: "Cloud projects" }).click();
  const dialog = page.getByRole("dialog", { name: "Welcome to OpenPaint" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('input[type="email"]')).toBeVisible();
  await expect(projectsDialog(page)).toBeHidden();
});

test("signed-out: /login and /signup stay on their forms", async () => {
  const page = signedOut;
  for (const [path, heading] of [["/login", "Sign in"], ["/signup", "Create account"]]) {
    await page.goto(base + path);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('input[type="email"]')).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(new URL(page.url()).pathname).toBe(path);
  }
});

test("signed-in: signs in through the /login form and lands in the editor", async () => {
  const page = signedIn;
  await page.goto(base + "/login");
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill(password);
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  const formError = page.locator("form [role=alert]").first();
  await Promise.race([
    page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 }),
    formError.waitFor({ timeout: 30_000 }).then(async () => {
      throw new Error(`sign-in form error: ${await formError.innerText()}`);
    }),
  ]);
  expect(await showsAccountMenu(page), "toolbar account menu is for E2E_EMAIL").toBe(true);
  const user = await persistedUser(page);
  expect(Boolean(user?.uid && user?.idToken), "Firebase session persisted with an ID token").toBe(true);
  session.uid = user.uid;
  session.idToken = user.idToken;
});

test("signed-in: editor shows cloud save and no guest prompt", async () => {
  const page = signedIn;
  await expect(page.locator('header button[title="Save to cloud (Ctrl+S)"]')).toBeVisible();
  await expect(page.locator('header button[title="Open Project"]')).toBeVisible();
  await expect(page.getByRole("region", { name: "Cloud save notice" })).toHaveCount(0);
  await expect(page.locator("header").getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
});

test("signed-in: Your Projects loads the account's cloud projects from Firestore", async () => {
  const page = signedIn;
  const dialog = projectsDialog(page);
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  const summary = dialog.locator("p").first();
  await expect(summary).toHaveText(projectsSummary, { timeout: 30_000 });
  await expect(dialog.getByRole("alert"), "project load error").toHaveCount(0);
  const text = await summary.innerText();
  session.uiProjectCount = text.startsWith("No projects") ? 0 : Number.parseInt(text, 10);
  expect(session.projectId, "editor talked to Firestore").not.toBe("");
});

test("signed-in: session survives a reload of the editor", async () => {
  const page = signedIn;
  await page.reload();
  expect(await showsAccountMenu(page), "toolbar account menu is for E2E_EMAIL after reload").toBe(true);
  await expect(projectsDialog(page).locator("p").first()).toHaveText(projectsSummary, { timeout: 30_000 });
  expect((await persistedUser(page))?.uid === session.uid, "same Firebase user after reload").toBe(true);
});

for (const path of ["/login", "/signup"]) {
  test(`signed-in: ${path} sends a signed-in visitor back to the editor`, async () => {
    const page = signedIn;
    await page.goto(base + path);
    await page.waitForURL((u) => u.pathname === "/", { timeout: 30_000 });
    expect(await showsAccountMenu(page), "toolbar account menu is for E2E_EMAIL").toBe(true);
  });
}

test("signed-in: Firestore returns only the account's own projects", async () => {
  const res = await api(runQueryUrl(), { method: "POST", body: ownProjectsQuery(session.uid), auth: `Bearer ${session.idToken}` });
  expect(res.status, "runQuery for own projects").toBe(200);
  const docs = (Array.isArray(res.json) ? res.json : []).filter((r) => r.document).map((r) => r.document);
  expect(docs.every((d) => d.fields?.userId?.stringValue === session.uid), "every project belongs to the account").toBe(true);
  expect(docs.length, "REST project count matches Your Projects").toBe(session.uiProjectCount);
});

test("signed-in: Firestore refuses to list other users' projects", async () => {
  const all = await api(runQueryUrl(), {
    method: "POST", body: { structuredQuery: { from: [{ collectionId: "projects" }], limit: 1 } }, auth: `Bearer ${session.idToken}`,
  });
  expect(all.status, "unfiltered projects query").toBe(403);
  const other = await api(runQueryUrl(), { method: "POST", body: ownProjectsQuery(OTHER_UID), auth: `Bearer ${session.idToken}` });
  expect(other.status, "another user's projects query").toBe(403);
});

test("signed-in: Storage allows reads under the account's own folder", async () => {
  const res = await api(storageObjectUrl(session.uid), { auth: `Firebase ${session.idToken}` });
  expect(res.status, "own folder read reaches the (missing) object instead of a rules denial").toBe(404);
});

test("signed-in: Storage refuses another user's folder", async () => {
  const res = await api(storageObjectUrl(OTHER_UID), { auth: `Firebase ${session.idToken}` });
  expect(res.status, "another user's folder").toBe(403);
});

test("signed-out: Firestore refuses the account's projects without a token", async () => {
  const res = await api(runQueryUrl(), { method: "POST", body: ownProjectsQuery(session.uid) });
  expect(res.status, "unauthenticated runQuery").toBe(403);
});

test("signed-out: Firestore rejects a forged ID token", async () => {
  const forged = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwcmV2aWV3LXNtb2tlIn0.forged-signature-preview-smoke";
  const res = await api(runQueryUrl(), { method: "POST", body: ownProjectsQuery(session.uid), auth: `Bearer ${forged}` });
  expect(res.status, "forged token runQuery").toBe(401);
});

test("signed-out: Storage refuses the account's folder without a token", async () => {
  const res = await api(storageObjectUrl(session.uid));
  expect(res.status, "unauthenticated Storage read").toBe(403);
});
