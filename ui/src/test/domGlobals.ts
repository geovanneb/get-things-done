/**
 * Puts a browser-like `window` and `document` (happy-dom) on the Node globals, for the DOM tests. Imported by
 * `./dom` before React DOM loads: React decides once, when it loads, whether it runs in a browser. Never imported by
 * the app.
 */
import { GlobalRegistrator } from '@happy-dom/global-registrator';

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost:3001/' });

// Tells React that tests wrap their updates in act(), so it applies them before the test reads the page.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
