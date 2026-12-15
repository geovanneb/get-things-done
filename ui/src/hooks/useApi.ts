import { useLanguage } from '@/i18n/LanguageProvider';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';

interface ApiResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  refetch: () => void;
}

/** `workspace`: the request says it is about that workspace, and is refused when another is open (see apiFor). */
export function useApi<T>(url: string, deps: unknown[] = [], workspace?: string): ApiResult<T> {
  const { t } = useLanguage();
  // A new URL or workspace must hide the previous response even before effects run.
  const request = useMemo(() => ({ url, workspace }), [url, workspace]);
  const [result, setResult] = useState<{
    request: typeof request;
    data: T | null;
    error: string | null;
  } | null>(null);
  const active = useRef<typeof request | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchData = useCallback(async () => {
    // A mutation may finish after navigation and call the refetch it captured on the old page.
    if (active.current !== request) return;
    const { url, workspace } = request;
    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = new AbortController();
    abortRef.current = controller;

    // Refresh the same resource quietly, keeping its data through transient errors.
    setResult((old) => old?.request === request && old.data !== null ? { ...old, error: null } : null);

    try {
      const res = await fetch(url, { signal: controller.signal, headers: workspace ? { 'X-GTD-Workspace': encodeURIComponent(workspace) } : {} });
      if (!res.ok) {
        const text = await res.text().catch(() => res.statusText);
        throw new Error(text || `HTTP ${res.status}`);
      }
      const json = await res.json();
      if (controller.signal.aborted) return;
      setResult({ request, data: json, error: null });
    } catch (err) {
      if (controller.signal.aborted) return;
      const error = err instanceof Error ? err.message : t('useApi.unknownError');
      setResult((old) => ({ request, data: old?.request === request ? old.data : null, error }));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, ...deps, t]);

  useEffect(() => {
    active.current = request;
    void fetchData();
    return () => {
      active.current = null;
      abortRef.current?.abort();
    };
  }, [fetchData, request]);

  const current = result?.request === request ? result : null;
  return { data: current?.data ?? null, loading: !current, error: current?.error ?? null, refetch: fetchData };
}
