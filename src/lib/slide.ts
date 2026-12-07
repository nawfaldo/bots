import { invalidateAll } from '$app/navigation';

// Login transition, the same as Quant's: the fake 522 page is frozen, cut into six horizontal
// bands, and the bands slide off to the left (top band fastest), uncovering the chat underneath.

const BANDS = 6;
const EASE = 'cubic-bezier(0.65, 0, 0.35, 1)';
const duration = (i: number) => 450 + i * 80;

const app = () => document.querySelector('body > div') as HTMLElement;

// A fixed layer holding six copies of the page as it looks now, each clipped to a sixth of the screen.
function freeze(bg: string) {
	const src = app();
	const { innerWidth: w, innerHeight: h, scrollX: x, scrollY: y } = window;
	const layer = document.createElement('div');
	layer.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none';
	const parts: HTMLElement[] = [];
	const views: HTMLElement[] = [];
	for (let i = 0; i < BANDS; i++) {
		const top = (i * h) / BANDS;
		const bottom = Math.max(0, h - ((i + 1) * h) / BANDS - 1);
		const part = document.createElement('div');
		part.style.cssText = `position:absolute;inset:0;clip-path:inset(${top}px 0 ${bottom}px 0)`;
		const view = document.createElement('div');
		view.style.cssText = `position:absolute;left:0;top:0;width:${w}px;height:${h}px;overflow:hidden;background:${bg}`;
		view.appendChild(src.cloneNode(true));
		part.appendChild(view);
		layer.appendChild(part);
		parts.push(part);
		views.push(view);
	}
	document.body.appendChild(layer);
	for (const v of views) {
		v.scrollTop = y;
		v.scrollLeft = x;
	}
	return { layer, parts };
}

export async function login() {
	const front = freeze('#f5f4f0');
	await invalidateAll(); // the layout now gets a user and renders the chat
	window.scrollTo(0, 0);
	await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	await new Promise((r) => setTimeout(r, 250));
	await Promise.all(
		front.parts.map(
			(p, i) =>
				p.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-100%)' }], {
					duration: duration(i),
					easing: EASE,
					fill: 'forwards'
				}).finished
		)
	);
	front.layer.remove();
}
