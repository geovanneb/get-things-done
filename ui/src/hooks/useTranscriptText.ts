import React from 'react';
import { readTranscript, SOURCE_DIGEST_HEADER } from '@/utils/speakerLabels';

/** A transcript or notes, read once: the text, and whether it is the transcript with the hash asked for. */
export interface TranscriptText {
  loaded: { text: string; verified: boolean } | null;
  error: string | null;
  /** Read it again: everything taken from it is replaced together. */
  retry: () => void;
}

/**
 * Reads the text at `url` once per attempt (nothing while `url` is undefined). Everything the page shows of it (the
 * lines, the labels, each speaker's first words) and the check that it is the transcript with `expected` come from
 * this one response, so they can never be of two different files. `failed` words an error without a message.
 */
export function useTranscriptText(url: string | undefined, expected: string | null, failed: (status: number) => string): TranscriptText {
  const [attempt, setAttempt] = React.useState(0);
  const source = React.useMemo(() => ({ url, expected, attempt }), [url, expected, attempt]);
  const [result, setResult] = React.useState<(Omit<TranscriptText, 'retry'> & { source: typeof source }) | null>(null);
  const failedRef = React.useRef(failed);
  failedRef.current = failed;
  React.useEffect(() => {
    const { url, expected } = source;
    if (!url) return undefined;
    const abort = new AbortController();
    fetch(url, { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { message?: string } | null;
          throw new Error(body?.message ?? failedRef.current(res.status));
        }
        const read = await readTranscript(await res.arrayBuffer(), expected, res.headers.get(SOURCE_DIGEST_HEADER));
        if (!abort.signal.aborted) setResult({ source, loaded: read, error: null });
      })
      .catch((err: Error) => { if (!abort.signal.aborted) setResult({ source, loaded: null, error: err.message }); });
    return () => abort.abort();
  }, [source]);
  const retry = React.useCallback(() => setAttempt((n) => n + 1), []);
  const current = result?.source === source ? result : null;
  return { loaded: current?.loaded ?? null, error: current?.error ?? null, retry };
}
