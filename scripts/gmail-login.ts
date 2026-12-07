// One-time setup for November Rain: opens Chrome with the bot's own profile so you can sign in to Gmail.
// Run: bun run gmail:login — sign in to every account, then close the Chrome window.
import { openLoginWindow } from '../src/lib/server/chrome.ts';
import { gmailAccounts, PROFILE_DIR } from '../src/lib/server/gmail.ts';

console.log(`Sign in to ${gmailAccounts().join(' and ') || 'the accounts in GMAIL_ACCOUNTS (.env)'}`);
console.log('(use "Add another account" for the second one), then close the Chrome window.');
await openLoginWindow(PROFILE_DIR, 'https://accounts.google.com/AddSession?continue=https://mail.google.com/mail/');
console.log('Done. November Rain will use these sign-ins.');
