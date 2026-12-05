/** Enhance the real next-page link. Only one cursor request may own the list at a time. */
export function mountCatalogueLoading({ controls, next, getPage, append, count }) {
  const scroll = controls.querySelector("[data-load-on-scroll]");
  const all = controls.querySelector("[data-load-all]");
  const status = controls.querySelector("[data-load-status]");
  const allLabel = all.textContent;
  const url = new URL(next.href);
  const limit = url.searchParams.get("limit") ?? "50";
  const seen = new Set(new URLSearchParams(location.search).getAll("cursor"));
  let cursor = url.searchParams.get("cursor");
  let active = null;
  let loadAll = false;
  let failed = false;
  let onPage = true;

  const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
    if (scroll.checked && !failed && entries.some(entry => entry.isIntersecting)) void load();
  }, { rootMargin: "0px 0px 300px 0px" }) : null;

  function watchEnd() {
    observer?.disconnect();
    if (onPage && scroll.checked && cursor && !failed && !active) observer?.observe(next);
  }

  function update() {
    const shown = count();
    const progress = `${shown.toLocaleString()} ${shown === 1 ? "item" : "items"} shown`;
    status.textContent = failed ? `${progress}. Couldn't load more items.`
      : active ? `${progress}. Loading…` : cursor ? progress : `${progress}. End of results.`;
    all.textContent = loadAll ? "Pause loading" : allLabel;
    all.disabled = !cursor;
    scroll.disabled = !observer || !cursor || loadAll;
    next.hidden = !cursor;
    next.setAttribute("aria-disabled", String(Boolean(active)));
    next.textContent = failed ? "Retry loading" : active ? "Loading…" : `Load next ${limit}`;
  }

  async function load(focusNew = false) {
    if (!onPage || active || !cursor) return;
    const request = new AbortController();
    active = request;
    failed = false;
    observer?.disconnect();
    try {
      do {
        update();
        const query = new URLSearchParams(url.search);
        query.set("facets", "0");
        const page = await getPage(query, request.signal);
        if (request.signal.aborted) return;
        const after = page.nextCursor;
        if (!Array.isArray(page.data) || (after !== null && (!page.data.length || typeof after !== "string" || !after || after === cursor || seen.has(after)))) {
          throw new Error("Invalid catalogue page");
        }
        const first = append(page.data);
        seen.add(cursor);
        cursor = after;
        if (cursor) {
          url.searchParams.set("cursor", cursor);
          next.href = url.href;
        }
        if (focusNew && first && document.activeElement === next) first.focus({ preventScroll: true });
      } while (loadAll && cursor);
    } catch {
      failed = !request.signal.aborted;
    } finally {
      active = null;
      loadAll = false;
      update();
      watchEnd();
    }
  }

  next.addEventListener("click", event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void load(event.detail === 0);
  });
  scroll.addEventListener("change", watchEnd);
  all.addEventListener("click", () => {
    if (loadAll) {
      active?.abort();
      return;
    }
    loadAll = true;
    scroll.checked = false;
    update();
    void load();
  });
  window.addEventListener("pagehide", () => {
    onPage = false;
    observer?.disconnect();
    loadAll = false;
    active?.abort();
  });
  window.addEventListener("pageshow", () => { onPage = true; watchEnd(); });
  scroll.checked = Boolean(observer);
  controls.hidden = false;
  update();
  watchEnd();
}
