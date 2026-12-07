import type { LayoutServerLoad } from './$types';

// Logged out: values for the fake Cloudflare 522 page (a fresh Ray ID, the time in UTC, the visitor's IP).
export const load: LayoutServerLoad = ({ locals, request, getClientAddress }) => {
	if (locals.user) return { locked: null };
	const hex = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
	return {
		locked: {
			ray: hex,
			time: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
			ip: request.headers.get('cf-connecting-ip') ?? getClientAddress()
		}
	};
};
