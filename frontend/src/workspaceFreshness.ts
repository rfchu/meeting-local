// macOS can restore a hidden WKWebView without a document visibility change.
export function onWorkspaceResume(refresh: () => void) {
  let timer: number | undefined;
  const schedule = () => {
    if (document.hidden || timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (!document.hidden) refresh();
    }, 80);
  };
  const events = ["focus", "pageshow", "online", "tingji-workspace-resume"];
  events.forEach(name => window.addEventListener(name, schedule));
  document.addEventListener("visibilitychange", schedule);
  return () => {
    clearTimeout(timer);
    events.forEach(name => window.removeEventListener(name, schedule));
    document.removeEventListener("visibilitychange", schedule);
  };
}

function entry(page: Document) {
  const path = page.querySelector('script[type="module"][src^="/assets/index-"]')?.getAttribute("src");
  return path && /^\/assets\/index-[\w-]+\.js$/.test(path) ? path : null;
}

export function watchWorkspaceBuild(canReload: () => boolean) {
  const current = entry(document);
  if (!current) return () => {};
  let pending = false;
  const controller = new AbortController();
  const check = async () => {
    if (pending || document.hidden || !canReload()) return;
    pending = true;
    try {
      const response = await fetch("/index.html", {
        cache: "no-store", redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok || !response.headers.get("Content-Type")?.includes("text/html")) return;
      const next = entry(new DOMParser().parseFromString(await response.text(), "text/html"));
      if (!next || controller.signal.aborted) return;
      const key = "tingji.workspace-build-transition";
      if (next === current) {
        sessionStorage.removeItem(key);
        return;
      }
      if (document.hidden || !canReload() || sessionStorage.getItem(key) === current + next) return;
      sessionStorage.setItem(key, current + next);
      window.location.reload();
    } catch {
      // A disconnected or unauthorized window retains its current document.
    } finally {
      pending = false;
    }
  };
  const unsubscribe = onWorkspaceResume(check);
  const initial = window.setTimeout(check, 100);
  const interval = window.setInterval(check, 30000);
  return () => {
    unsubscribe();
    clearTimeout(initial);
    clearInterval(interval);
    controller.abort();
  };
}
