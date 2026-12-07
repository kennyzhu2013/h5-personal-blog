import { useCallback, useEffect, useRef, useState } from "react";

const empty = {
  posts: [],
  page: 1,
  hasMore: false,
  total: 0,
  loading: false,
  loadingMore: false,
  error: "",
  meta: null,
};

function mergeUnique(prev, next) {
  const seen = new Set(prev.map((post) => post.slug));
  const added = [];
  for (const post of next || []) {
    if (seen.has(post.slug)) continue;
    seen.add(post.slug);
    added.push(post);
  }
  return added.length ? [...prev, ...added] : prev;
}

/**
 * `loadPage({ page, cursor })` must resolve to `{ posts, page, hasMore, total, nextCursor }`.
 */
export default function usePagedList(loadPage, deps, { enabled = true } = {}) {
  const [state, setState] = useState({ ...empty, loading: enabled });
  const lockRef = useRef(false);
  const pageRef = useRef(1);
  const cursorRef = useRef(null);
  const stateRef = useRef(state);
  const loadRef = useRef(loadPage);
  const genRef = useRef(0);
  stateRef.current = state;
  loadRef.current = loadPage;

  useEffect(() => {
    let cancelled = false;
    genRef.current += 1;
    lockRef.current = false;
    cursorRef.current = null;
    pageRef.current = 1;
    if (!enabled) {
      setState({ ...empty });
      return undefined;
    }
    setState((current) => ({ ...current, loading: true, error: "", posts: [] }));
    loadRef.current({ page: 1, cursor: null })
      .then((data) => {
        if (cancelled) return;
        pageRef.current = data.page || 1;
        cursorRef.current = data.nextCursor || null;
        setState({
          posts: mergeUnique([], data.posts),
          page: data.page || 1,
          hasMore: Boolean(data.hasMore),
          total: data.total || 0,
          loading: false,
          loadingMore: false,
          error: "",
          meta: data,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setState({ ...empty, loading: false, error: err.message || "无法加载" });
      });
    return () => {
      cancelled = true;
    };
    // Caller passes the values that should reset the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, enabled]);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (!enabled || lockRef.current || !current.hasMore || current.loading || current.loadingMore) return;
    lockRef.current = true;
    const gen = genRef.current;
    const next = pageRef.current + 1;
    setState((prev) => ({ ...prev, loadingMore: true, error: "" }));
    loadRef.current({ page: next, cursor: cursorRef.current })
      .then((data) => {
        if (gen !== genRef.current) return;
        pageRef.current = data.page || next;
        cursorRef.current = data.nextCursor || null;
        setState((prev) => ({
          ...prev,
          posts: mergeUnique(prev.posts, data.posts),
          page: data.page || next,
          hasMore: Boolean(data.hasMore),
          total: data.total ?? prev.total,
          loadingMore: false,
          meta: data,
        }));
      })
      .catch((err) => {
        if (gen !== genRef.current) return;
        setState((prev) => ({ ...prev, loadingMore: false, error: err.message || "加载失败" }));
      })
      .finally(() => {
        if (gen === genRef.current) lockRef.current = false;
      });
  }, [enabled]);

  return { ...state, loadMore };
}
