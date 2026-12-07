// One-time setup for Miracle and Sleeper: opens Chrome with the bot's own profile so you can sign in to
// the LMS. Run: bun run lms:login — sign in with your Telkom University Microsoft account, tick
// "Stay signed in", wait for the dashboard, then close the Chrome window.
import { openLoginWindow } from '../src/lib/server/chrome.ts';
import { LMS, PROFILE_DIR } from '../src/lib/server/lms.ts';

console.log('Sign in to the LMS with your Microsoft account and choose "Yes" on "Stay signed in?".');
console.log('When the dashboard shows, close the Chrome window.');
await openLoginWindow(PROFILE_DIR, `${LMS}/auth/oidc/?source=loginpage`);
console.log('Done. Miracle and Sleeper will use this sign-in.');
