import { cleanup, fakeFetch, render, settle } from '@/test/dom';
import { useApi } from './useApi';
import { useTranscriptText } from './useTranscriptText';

let previous: (() => void) | undefined;
const seen: string[] = [];
function Probe({ url, workspace }: { url: string; workspace: string }) {
  const { data, error, refetch } = useApi<{ title: string }>(url, [], workspace);
  if (workspace === 'A') previous = refetch;
  const { loaded } = useTranscriptText(url + '/text', null, () => 'Missing');
  seen.push([data?.title, loaded?.text].join('|'));
  return <div>{error ?? data?.title}</div>;
}

fakeFetch({
  '/one': { title: 'Planning' },
  '/one/text': () => new Response('Draft'),
});
const page = await render(<Probe url="/one" workspace="A" />);
await settle();
if (!seen.includes('Planning|Draft')) throw new Error('Fixture was not read');
seen.length = 0;
await page.rerender(<Probe url="/two" workspace="A" />);
await settle();
const wrongUrl = seen.some((s) => s !== '|');
await page.rerender(<Probe url="/one" workspace="A" />);
await settle();
const asked = fakeFetch({});
seen.length = 0;
await page.rerender(<Probe url="/one" workspace="B" />);
await settle();
const wrongWorkspace = seen.some((s) => s.startsWith('Planning|'));
asked.length = 0;
previous?.();
await settle();
await cleanup();
if (asked.length) throw new Error('A late callback from the previous workspace restarted the old request');
if (wrongUrl || wrongWorkspace) throw new Error(`A previous response was shown after changing URL: ${wrongUrl}, workspace: ${wrongWorkspace}`);
console.log('PASS  requests never show the previous file or workspace while loading or after an error');
