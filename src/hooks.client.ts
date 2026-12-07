import type { HandleClientError } from '@sveltejs/kit/hooks';

/** Errors in the browser (the "500 Internal Error" page drawn client-side) are sent to the server's error log. */
export const handleError: HandleClientError = ({ error, event }) => {
	const stack = error instanceof Error ? (error.stack ?? error.message) : String(error);
	console.error(error);
	navigator.sendBeacon?.('/api/client-error', JSON.stringify({ path: event.url.pathname, stack }));
};
