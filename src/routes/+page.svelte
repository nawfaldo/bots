<script lang="ts">
	import { onMount, tick, untrack } from 'svelte';
	import { backOut } from 'svelte/easing';
	import { fade, type TransitionConfig } from 'svelte/transition';
	import { invalidateAll } from '$app/navigation';
	import LiquidGlass from '#lib/components/LiquidGlass.svelte';
	import { formatParts, speechOf, type TextPart } from '#lib/text.ts';
	import { playIncoming, unlockSound } from '#lib/sound.ts';
	import type { PageProps } from './$types';

	type Message = {
		role: 'user' | 'assistant';
		text: string;
		error?: boolean;
		createdAt: Date;
		/** Added in this session, so it animates in (history loads without animation). */
		fresh?: boolean;
		/** Assistant placeholder: show the typing bubble. */
		typing?: boolean;
		/** The model is reasoning before it answers. */
		thinking?: boolean;
		/** Receipt under your last message. */
		status?: 'delivered' | 'read';
		readAt?: Date;
	};

	let { data }: PageProps = $props();

	let messages = $state<Message[]>([]);
	let conversationId = $state<string | null>(null);
	let input = $state('');
	let busy = $state(false);
	/** Conversation list overlay on small screens (always visible from md up). */
	let listOpen = $state(false);
	let scroller = $state<HTMLElement>();
	/** Writing the first message of a new conversation (cookie c=new). */
	let composing = $state(false);
	/** Nothing open: the chat area stays blank. */
	const blank = $derived(!conversationId && !composing);

	type Conversation = (typeof data.conversations)[number];
	/** The sidebar list from the last poll, until the next page load replaces it. */
	let polled = $state<Conversation[] | null>(null);
	const conversations = $derived(polled ?? data.conversations);

	/** Same name (and so the same avatar) in the sidebar row and the header. */
	const title = $derived(conversations.find((c) => c.id === conversationId)?.title ?? 'New Message');
	const unreadTotal = $derived(conversations.reduce((n, c) => n + c.unread, 0));
	/** Shown next to the back button on small screens, like iOS. */
	const unreadElsewhere = $derived(
		conversations.reduce((n, c) => n + (c.id === conversationId ? 0 : c.unread), 0)
	);

	// Reset local state whenever the server loads a (different) conversation.
	$effect.pre(() => {
		// Build the list before assigning: reading `messages` here would make this effect loop.
		const loaded: Message[] = data.messages.map((m) => ({ ...m }));
		if (loaded.at(-1)?.role === 'user') loaded.at(-1)!.status = 'delivered';
		// Messages that arrived in the open conversation (a bot posting) animate in.
		const prev = untrack(() => ({ id: conversationId, count: messages.length }));
		if (prev.id === data.conversationId) for (const m of loaded.slice(prev.count)) m.fresh = true;
		// Another conversation opened: stop her voice. Not on the first run: this effect runs while the page
		// starts, before the voice state below exists.
		else if (prev.id !== null) untrack(() => hush());
		messages = loaded;
		conversationId = data.conversationId;
		composing = data.composing;
		polled = null;
		scrollToBottom();
	});

	/** Check for new messages (bots post on their own schedule) and chime when one arrives. */
	async function poll() {
		if (busy) return;
		const res = await fetch('/api/conversations').catch(() => null);
		if (!res?.ok || busy) return;
		const list: Conversation[] = (await res.json()).map((c: Conversation) => ({ ...c, updatedAt: new Date(c.updatedAt) }));
		if (list.reduce((n, c) => n + c.unread, 0) > unreadTotal) playIncoming();
		polled = list;
		openIfUnread();
	}

	/**
	 * Load a conversation without changing the URL (it stays at /): the server reads the open
	 * conversation from the `c` cookie. Written right before every reload so another tab that
	 * switched conversations can't swap this one.
	 */
	function show(id: string | null) {
		document.cookie = `c=${id ?? ''}; path=/; max-age=31536000; samesite=lax`;
		return invalidateAll();
	}

	/** New messages in the conversation on screen are read right away (the reload marks them). */
	function openIfUnread() {
		const open = conversations.find((c) => c.id === conversationId);
		if (open?.unread && document.visibilityState === 'visible' && !busy) show(conversationId);
	}

	onMount(() => {
		unlockSound();
		const timer = setInterval(poll, 10_000);
		const onVisible = () => {
			if (document.visibilityState === 'visible') {
				openIfUnread();
				poll();
			}
		};
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener('visibilitychange', onVisible);
		};
	});

	// --- Voice: a roleplay character with a voice reads its spoken lines aloud. /api/tts/plan says how each
	// line is said (mood, Japanese); /api/tts speaks one line. Line 1 plays as soon as it is ready while the
	// next one is made, so she starts talking after a few seconds instead of after the whole message.
	type Line = { mood: string; text: string; lang: string; q: number; show: string; parts?: { say: string; show: string }[] };
	/** The message whose voice is loading or playing. */
	// line: the English sentence being said; part: the piece of it being said now (a long sentence's clause).
	let speaking = $state<{ i: number; loading: boolean; q?: number; line?: string; part?: string } | null>(null);
	let audio: HTMLAudioElement | undefined;
	/** Bumped by every say() and hush(): an older run sees it changed and stops. */
	let run = 0;
	/** Spoken lines by their text and mood, so replaying doesn't synthesize again. */
	const lineCache = new Map<string, Promise<{ url: string; starts: number[] }>>();

	function hush() {
		run++;
		audio?.pause();
		audio = undefined;
		speaking = null;
	}

	const post = (url: string, body: unknown) =>
		fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(
			(res) => (res.ok ? res : Promise.reject(new Error(`${url} failed (${res.status})`)))
		);

	function lineAudio(line: Line) {
		const key = JSON.stringify(line);
		let url = lineCache.get(key);
		if (!url) {
			// starts: when each of the line's parts begins in the clip (seconds), for the highlight.
			url = post('/api/tts', { conversationId, ...line }).then(async (res) => ({
				starts: (res.headers.get('x-part-starts') ?? '').split(',').filter(Boolean).map(Number),
				url: URL.createObjectURL(await res.blob())
			}));
			url.catch(() => lineCache.delete(key));
			lineCache.set(key, url);
		}
		return url;
	}

	// --- EN/JP: the language she speaks in, one choice for every bubble, kept in the "voice" cookie (the server
	// reads it too, to get her lines ready in that language). The text always stays English, like subtitles. ---
	let japanese = $state(untrack(() => data.voiceLang === 'ja'));

	// --- The right bar: the story calendar, open or closed as kept in the "calendar" cookie. ---
	// The right bar's inset grouped lists (iOS settings style).
	const card = 'overflow-hidden rounded-[22px] bg-white dark:bg-[#3e3e3e]';
	const heading = 'mt-7 mb-1.5 px-4 text-[13px] text-black/50 dark:text-white/50';
	const item = 'ml-4 py-2.5 pr-4';
	const line = 'border-t border-black/10 dark:border-white/10';

	let calendarOpen = $state(untrack(() => data.calendarOpen));
	const showCalendar = $derived(calendarOpen && !!data.calendar && !blank);

	// The story clock is still moving on after a reply (a quick model call): look again shortly, so the story time
	// under the reply, the header and the right bar catch up without a manual reload.
	$effect(() => {
		if (!data.storyPending || !data.conversationId || busy) return;
		const id = data.conversationId;
		const timer = setTimeout(() => !busy && conversationId === id && show(id), 3000);
		return () => clearTimeout(timer);
	});

	function setCalendarOpen(open: boolean) {
		calendarOpen = open;
		document.cookie = `calendar=${open ? 'open' : ''}; path=/; max-age=31536000; samesite=lax`;
	}

	/** Number the quotes of a message (q), to highlight the one being spoken. */
	const quoted = (parts: TextPart[]) => {
		let q = 0;
		return parts.map((p) => (p.kind === 'quote' ? { ...p, q: q++ } : { ...p, q: undefined }));
	};

	/**
	 * A quote split around what is being said in it: [before, said, after] ('' said if none). said is the piece of
	 * the sentence she is on (found inside that sentence), or the whole sentence when it has no pieces.
	 */
	function saying(i: number, part: { text: string; q?: number }): [string, string, string] {
		const line = speaking?.i === i && speaking.q === part.q ? speaking.line : undefined;
		const at = line ? part.text.indexOf(line) : -1;
		if (!line || at < 0) return [part.text, '', ''];
		const piece = speaking?.part;
		const inLine = piece ? line.indexOf(piece) : -1;
		const [from, said] = piece && inLine >= 0 ? [at + inLine, piece] : [at, line];
		return [part.text.slice(0, from), said, part.text.slice(from + said.length)];
	}

	function toggleJa() {
		// Switching stops her; the next play is in the other language.
		hush();
		japanese = !japanese;
		document.cookie = `voice=${japanese ? 'ja' : 'en'}; path=/; max-age=31536000; samesite=lax`;
	}

	/** Play message i aloud, or stop it if it is the one playing. */
	async function say(i: number) {
		if (speaking?.i === i) return hush();
		hush();
		const mine = run;
		speaking = { i, loading: true };
		try {
			const lines: Line[] = await (
				await post('/api/tts/plan', { conversationId, text: messages[i].text, lang: japanese ? 'ja' : 'en' })
			).json();
			// Ask for every line at once: the server makes them one after another, so later lines are ready
			// before the ones before them finish playing.
			const made = lines.map((l) => lineAudio(l));
			made.forEach((p) => p.catch(() => {}));
			for (let k = 0; k < lines.length && run === mine; k++) {
				const { url, starts } = await made[k];
				if (run !== mine) return;
				const clip = (audio = new Audio(url));
				const parts = lines[k].parts;
				const partAt = () => {
					if (!parts || starts.length !== parts.length) return undefined;
					return parts[starts.findLastIndex((t) => t <= clip.currentTime)]?.show ?? parts[0].show;
				};
				speaking = { i, loading: false, q: lines[k].q, line: lines[k].show, part: partAt() };
				await new Promise<void>((done) => {
					clip.onended = clip.onpause = () => done();
					clip.play().catch(() => done());
					// The highlight follows her through the sentence, part by part.
					const follow = () => {
						if (audio !== clip || clip.paused || clip.ended || !speaking) return;
						const part = partAt();
						if (part !== speaking.part) speaking.part = part;
						requestAnimationFrame(follow);
					};
					if (parts) requestAnimationFrame(follow);
				});
				// A pause like speech has: longer where her action comes between two lines, or after a trailing "...".
				const after = lines[k + 1];
				if (after) await new Promise((r) => setTimeout(r, after.q !== lines[k].q ? 700 : /(…|\.\.\.)[」"]?$/.test(lines[k].text) ? 450 : 200));
			}
		} catch (err) {
			console.error(err);
		}
		if (run === mine) hush();
	}

	async function scrollToBottom() {
		await tick();
		scroller?.scrollTo({ top: scroller.scrollHeight });
	}

	async function send(e: SubmitEvent) {
		e.preventDefault();
		const message = input.trim();
		if (!message || busy) return;

		input = '';
		busy = true;
		messages.push({ role: 'user', text: message, createdAt: new Date(), fresh: true });
		messages.push({ role: 'assistant', text: '', createdAt: new Date(), fresh: true });
		const mine = messages[messages.length - 2];
		const reply = messages[messages.length - 1];
		scrollToBottom();

		// Like iMessage: Delivered, then Read, then the typing bubble, then the reply.
		const markRead = () => {
			if (mine.status === 'read') return;
			mine.status = 'read';
			mine.readAt = new Date();
		};
		let readTimer: ReturnType<typeof setTimeout> | undefined;

		try {
			const res = await fetch('/api/chat', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ message, conversationId })
			});
			if (!res.ok || !res.body) throw new Error(`Request failed (${res.status})`);

			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			let buffer = '';
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				buffer += value;
				const lines = buffer.split('\n');
				buffer = lines.pop()!;
				for (const line of lines.filter(Boolean)) {
					const evt = JSON.parse(line);
					if (evt.type === 'start') {
						mine.status = 'delivered';
						readTimer = setTimeout(() => {
							markRead();
							reply.typing = true;
							scrollToBottom();
						}, 600);
						if (evt.conversationId !== conversationId) {
							conversationId = evt.conversationId;
						}
					} else if (evt.type === 'thinking') {
						clearTimeout(readTimer);
						markRead();
						Object.assign(reply, { typing: true, thinking: true });
						scrollToBottom();
					} else if (evt.type === 'text') {
						if (!reply.text) playIncoming();
						markRead();
						reply.text += evt.text;
					} else if (evt.type === 'error') Object.assign(reply, { text: evt.message, error: true });
				}
				scrollToBottom();
			}
		} catch (err) {
			Object.assign(reply, { text: String(err), error: true });
		} finally {
			clearTimeout(readTimer);
			busy = false;
			// A character with a voice says its new reply aloud. By position: the list may have been reloaded
			// while the reply came in, and then `reply` is no longer in it.
			const at = messages.findLastIndex((m) => m.role === 'assistant');
			if (data.voice && at >= 0 && !reply.error && speechOf(reply.text)) say(at);
			// Reload so the sidebar picks up the new/updated conversation.
			if (conversationId) show(conversationId);
		}
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			(e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
		}
	}

	const HOUR = 3_600_000;
	const startOfDay = (d: Date) => new Date(d).setHours(0, 0, 0, 0);
	const daysAgo = (d: Date) => Math.round((startOfDay(new Date()) - startOfDay(d)) / (24 * HOUR));
	const time = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

	function dayLabel(d: Date) {
		const n = daysAgo(d);
		if (n === 0) return 'Today';
		if (n === 1) return 'Yesterday';
		if (n < 7) return d.toLocaleDateString([], { weekday: 'long' });
		return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
	}

	function listDate(d: Date) {
		const n = daysAgo(d);
		if (n === 0) return time(d);
		if (n < 7) return dayLabel(d);
		return d.toLocaleDateString([], { day: 'numeric', month: 'numeric', year: '2-digit' });
	}

	/** A story-date line above message i: the story's start above the opening, then wherever the story day changes. */
	function storyDayAt(i: number) {
		const story = data.story;
		if (!story) return null;
		if (i === 0) return story.start;
		const m = messages[i];
		const mark = m.role === 'user' ? story.marks[+m.createdAt] : undefined;
		return mark?.newDay ? mark : null;
	}

	/** Show a centered timestamp before the first message and after an hour-long gap. */
	const stamp = (i: number) => i === 0 || +messages[i].createdAt - +messages[i - 1].createdAt > HOUR;

	/** The last bubble of a run from the same sender gets the tail. */
	const tail = (i: number) =>
		i === messages.length - 1 || messages[i + 1].role !== messages[i].role || stamp(i + 1);

	/** Index of your last message, if nothing but the pending reply comes after it (it shows the receipt). */
	const receiptAt = $derived.by(() => {
		const i = messages.findLastIndex((m) => m.role === 'user');
		const answered = messages.slice(i + 1).some((m) => m.text || m.error);
		return i >= 0 && !answered && messages[i].status ? i : -1;
	});

	// --- Animations (skipped for history and for reduced motion) ---
	const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

	/** Your bubble rises out of the input field and settles with a little spring. */
	function rise(_: Element, fresh?: boolean): TransitionConfig {
		if (!fresh || still()) return { duration: 0 };
		return {
			duration: 420,
			easing: backOut,
			css: (t, u) =>
				`transform-origin: bottom right; transform: translateY(${u * 56}px) scale(${0.92 + 0.08 * t}); opacity: ${Math.min(1, t * 2)}`
		};
	}

	/** Their bubble (or the typing bubble) pops out from its tail corner. */
	function pop(_: Element, fresh?: boolean): TransitionConfig {
		if (!fresh || still()) return { duration: 0 };
		return {
			duration: 380,
			easing: backOut,
			css: (t) => `transform-origin: bottom left; transform: scale(${0.55 + 0.45 * t}); opacity: ${Math.min(1, t * 3)}`
		};
	}

	function appear(node: Element, { fresh, mine }: { fresh?: boolean; mine: boolean }) {
		return mine ? rise(node, fresh) : pop(node, fresh);
	}

	/** Typing dots brighten one after another, forever. */
	function pulse(node: HTMLElement, delay: number) {
		if (still()) return;
		const a = node.animate(
			[
				{ opacity: 0.35, transform: 'scale(0.85)' },
				{ opacity: 1, transform: 'scale(1)' },
				{ opacity: 0.35, transform: 'scale(0.85)' }
			],
			{ duration: 1300, delay, iterations: Infinity, easing: 'ease-in-out' }
		);
		return { destroy: () => a.cancel() };
	}

	// macOS colors: systemBlue (#007AFF / #0A84FF dark), Messages' received grey (#E9E9EB / #3B3B3D dark)
	// on the text background (#FFFFFF / #1E1E1E dark).
	const sentColor = 'bg-[#007aff] text-white dark:bg-[#0a84ff]';
	const receivedColor = 'bg-[#e9e9eb] text-black dark:bg-[#3b3b3d] dark:text-white';
	const sentFill = 'fill-[#007aff] dark:fill-[#0a84ff]';
	const receivedFill = 'fill-[#e9e9eb] dark:fill-[#3b3b3d]';

	const AVATARS: Record<string, string> = {
		'iochi-mari': '/avatars/iochi-mari.png'
	};
</script>

<svelte:head>
	<title>{unreadTotal ? `(${unreadTotal}) bots` : 'bots'}</title>
</svelte:head>

<!-- Contacts-style monogram (or character portrait when available) on Apple's grey gradient. -->
{#snippet avatar(name: string, size: string, id?: string | null)}
	{@const src = id ? AVATARS[id] : undefined}
	{#if src}
		<img
			{src}
			alt={name}
			class={[
				'shrink-0 rounded-lg bg-linear-to-b from-[#a5abb8] to-[#858994] object-cover',
				size
			]}
		/>
	{:else}
		<span
			class={[
				'flex shrink-0 items-center justify-center rounded-full bg-linear-to-b from-[#a5abb8] to-[#858994] font-medium text-white',
				size
			]}
		>
			{name === 'New Message' ? '' : name.trim().charAt(0).toUpperCase()}
		</span>
	{/if}
{/snippet}

{#snippet row(c: Conversation, active: boolean)}
	{#if !active && c.unread > 0}
		<!-- Unread dot in the margin left of the avatar, as in Messages; it doesn't shift the row. -->
		<span
			aria-label="Unread"
			class="absolute top-1/2 -left-1 size-2 -translate-y-1/2 rounded-full bg-[#007aff] dark:bg-[#0a84ff]"
		></span>
	{/if}
	{@render avatar(c.title, 'size-10 text-base', c.id)}
	<div class="min-w-0 flex-1">
		<div class="flex items-baseline gap-2">
			<span class="flex-1 truncate text-[13px] font-semibold">{c.title}</span>
			{#if !active && c.unread > 1}
				<span class="shrink-0 text-xs text-black/50 dark:text-white/55">{c.unread}</span>
			{/if}
			<span class={['shrink-0 text-xs', active ? 'text-white/80' : 'text-black/50 dark:text-white/55']}>
				{listDate(c.updatedAt)}
			</span>
		</div>
		<p class={['line-clamp-2 text-[13px] leading-snug', active ? 'text-white/80' : 'text-black/50 dark:text-white/55']}>
			{c.preview ?? ''}
		</p>
	</div>
{/snippet}

<div class="flex h-dvh bg-white text-black/85 dark:bg-[#1e1e1e] dark:text-white/85">
	<!-- Conversation list -->
	<aside
		class={[
			'fixed inset-0 z-20 flex-col bg-[#ececec] md:static md:z-auto md:flex md:w-80 md:shrink-0 dark:bg-[#323232]',
			listOpen || blank ? 'flex' : 'hidden'
		]}
	>
		<nav class="flex-1 overflow-y-auto px-2 py-3">
			{#if composing && !conversationId}
				<div class="flex items-center gap-2.5 rounded-lg bg-[#007aff] px-2.5 py-2 text-white dark:bg-[#0a84ff]">
					{@render avatar('New Message', 'size-10')}
					<span class="text-[13px] font-semibold">New Message</span>
				</div>
			{/if}
			{#each conversations as c (c.id)}
				{@const active = c.id === conversationId}
				<button
					type="button"
					onclick={() => {
						listOpen = false;
						show(c.id);
					}}
					class={['relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left', active && 'bg-[#007aff] text-white dark:bg-[#0a84ff]']}
				>
					{@render row(c, active)}
				</button>
			{/each}
		</nav>
	</aside>

	<!-- Chat. Blank until a conversation is picked: the header and input stay mounted but hidden,
	     so the glass sets up WebGL on page load rather than on the first click. -->
	<section class="relative flex min-w-0 flex-1 flex-col">
		<!-- Progressive blur behind the header: messages soften as they scroll under the name, strongest
		     at the top edge and fading out below it (stacked layers, each blurrier and masked shorter). -->
		<div aria-hidden="true" class={['pointer-events-none absolute inset-x-0 top-0 z-10 h-28', blank && 'invisible']}>
			<div class="absolute inset-0 backdrop-blur-[2px] mask-b-from-60% mask-b-to-100%"></div>
			<div class="absolute inset-0 backdrop-blur-sm mask-b-from-40% mask-b-to-80%"></div>
			<div class="absolute inset-0 backdrop-blur-md mask-b-from-20% mask-b-to-60%"></div>
			<div class="absolute inset-0 backdrop-blur-xl mask-b-from-0% mask-b-to-40%"></div>
			<div class="absolute inset-0 bg-linear-to-b from-white/80 via-white/40 to-transparent dark:from-[#1e1e1e]/80 dark:via-[#1e1e1e]/40"></div>
		</div>

		<!-- Floats over the top of the chat: avatar and name on liquid glass. -->
		<header
			class={['pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-14', blank && 'invisible']}
		>
			<button
				onclick={() => (listOpen = true)}
				aria-label="Conversations"
				class="pointer-events-auto absolute top-1/2 left-2 flex -translate-y-1/2 items-center p-1 text-[#007aff] md:hidden dark:text-[#0a84ff]"
			>
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" class="size-6">
					<path d="m12.5 4-6 6 6 6" stroke-linecap="round" stroke-linejoin="round" />
				</svg>
				{#if unreadElsewhere}
					<span
						class="-ml-0.5 min-w-5 rounded-full bg-[#007aff] px-1.5 text-center text-[13px] leading-5 font-semibold text-white dark:bg-[#0a84ff]"
					>
						{unreadElsewhere}
					</span>
				{/if}
			</button>
			<div class="flex max-w-full flex-col items-center">
				<!-- The avatar sits on top, overlapping the top edge of the glass name pill. -->
				{@render avatar(title, 'relative z-10 size-12 text-xl', conversationId)}
				<LiquidGlass
					source={scroller}
					hoverable={false}
					class="pointer-events-auto -mt-1 flex max-w-full min-w-0 items-center gap-0.5 rounded-full py-1 pl-3 text-[12px] font-medium {data.calendar && !calendarOpen && !blank ? 'pr-2' : 'pr-3'}"
				>
					<span class="truncate">{title}</span>
					{#if data.calendar && !calendarOpen && !blank}
						<button
							type="button"
							onclick={() => setCalendarOpen(true)}
							aria-label="Show story calendar"
							class="-my-1 -mr-1.5 shrink-0 cursor-pointer py-1 pr-1 pl-0.5 text-black/50 hover:text-black/80 dark:text-white/55 dark:hover:text-white/85"
						>
							<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" class="size-3">
								<path d="m7.5 4 6 6-6 6" stroke-linecap="round" stroke-linejoin="round" />
							</svg>
						</button>
					{/if}
				</LiquidGlass>
			</div>
		</header>

		<!-- The glass header and input refract this element, so it needs an explicit background. -->
		<main bind:this={scroller} class="flex-1 overflow-x-hidden overflow-y-auto bg-white dark:bg-[#1e1e1e]">
			<div class="mx-auto flex max-w-3xl flex-col px-5 pt-24 pb-20">
				{#each messages as m, i (i)}
					{@const mine = m.role === 'user'}
					{@const storyDay = storyDayAt(i)}
					<!-- Real time stamps, except in a story with its own calendar: there the story's date line takes their place. -->
					{#if stamp(i) && !data.story}
						<p class="mt-4 mb-1.5 text-center text-[11px] text-black/50 dark:text-white/55">
							<span class="font-semibold">{dayLabel(m.createdAt)}</span>
							{time(m.createdAt)}
						</p>
					{/if}
					{#if storyDay}
						<!-- The story's own date (calendar.ts), on the sidebar grey so it reads apart from real time. -->
						<p class="mt-4 mb-1.5 flex justify-center">
							<span class="rounded-full bg-[#ececec] px-2.5 py-0.5 text-[11px] text-black/60 dark:bg-[#323232] dark:text-white/65">
								{storyDay.icon} <span class="font-semibold">{storyDay.date}</span>
								{storyDay.time}
							</span>
						</p>
					{/if}
					{#if !mine && !m.text && !m.error}
						<!-- Pending reply: nothing until "Read", then the typing bubble. -->
						{#if m.typing}
							<div in:pop|global={m.fresh} class="mt-2.5 flex flex-col items-start">
								<div class={['relative flex items-center gap-1 rounded-[18px] px-3.5 py-3', receivedColor]} aria-label="Typing">
									{#each [0, 180, 360] as delay (delay)}
										<span use:pulse={delay} class="size-2 rounded-full bg-[#8e8e93] dark:bg-[#98989d]"></span>
									{/each}
									<!-- The typing bubble's "thought" tail: two small circles. -->
									<span class={['absolute -bottom-0.5 -left-0.5 size-3 rounded-full', receivedColor]}></span>
									<span class={['absolute -bottom-2 -left-2 size-1.5 rounded-full', receivedColor]}></span>
								</div>
								{#if m.thinking}
									<p in:fade={{ duration: 250 }} class="mt-2.5 ml-1 text-[11px] text-black/50 dark:text-white/55">
										Thinking…
									</p>
								{/if}
							</div>
						{/if}
					{:else}
						<div
							in:appear|global={{ fresh: m.fresh, mine }}
							class={[
								'flex items-center gap-2',
								mine ? 'justify-end' : 'justify-start',
								i > 0 && !stamp(i) && (messages[i - 1].role === m.role ? 'mt-0.5' : 'mt-2.5')
							]}
						>
							<div
								class={[
									'relative max-w-[75%] rounded-[18px] px-3.5 py-1.5 text-[15px] leading-snug break-words whitespace-pre-wrap',
									mine ? sentColor : receivedColor,
									m.error && 'text-[#ff3b30] dark:text-[#ff453a]'
								]}
							>
								{#each quoted(formatParts(m.text)) as part, j (j)}{#if part.kind === 'action'}<span class={mine ? 'text-white/70' : 'text-black/50 dark:text-white/55'}>{part.text}</span>{:else if part.q !== undefined}{@const [before, said, after] = saying(i, part)}{before}<!-- The sentence she is saying gets a soft blue mark. --><span class={['rounded-[4px] transition-colors duration-500', said ? 'bg-[#007aff]/30 dark:bg-[#0a84ff]/40' : 'bg-transparent']}>{said}</span>{after}{:else}{part.text}{/if}{/each}
								{#if tail(i)}
									<!-- The tail continues the bubble's edge into a point at its bottom corner. -->
									<svg
										viewBox="0 0 16 18"
										aria-hidden="true"
										class={[
											'absolute bottom-0 h-[18px] w-4',
											mine ? ['-right-[5px]', sentFill] : ['-left-[5px] -scale-x-100', receivedFill]
										]}
									>
										<path d="M4 0H11V8C11 13 13 16.3 16 18C12 18.6 7.5 17.4 4 14.6Z" />
									</svg>
								{/if}
							</div>
							{#if m.error}
								<span
									class="flex size-5 shrink-0 items-center justify-center rounded-full bg-[#ff3b30] text-xs font-bold text-white dark:bg-[#ff453a]"
									title="Something went wrong"
								>
									!
								</span>
							{/if}
						</div>
						{#if data.voice && !mine && !m.error && m.text && !(busy && i === messages.length - 1)}
							<!-- Under her reply: EN/JP switch and play/stop. -->
							<div class="mt-1 ml-1 flex items-center gap-1.5 text-[11px] font-semibold text-white">
								{#if data.voice}
									<button
										onclick={toggleJa}
										aria-label={japanese ? 'Speak English' : 'Speak Japanese'}
										class="flex h-5 min-w-6 cursor-pointer items-center justify-center hover:text-neutral-300"
									>
										{japanese ? 'JP' : 'EN'}
									</button>
									{#if speechOf(m.text)}
										<button
											onclick={() => say(i)}
											aria-label={speaking?.i === i ? 'Stop' : 'Play'}
											class="flex size-5 cursor-pointer items-center justify-center hover:text-neutral-300"
										>
											{#if speaking?.i === i && speaking.loading}
												<span class="size-2.5 animate-spin rounded-full border-[1.5px] border-current border-t-transparent"></span>
											{:else if speaking?.i === i}
												<svg viewBox="0 0 20 20" fill="currentColor" class="size-2.5"><rect x="4" y="4" width="12" height="12" rx="2" /></svg>
											{:else}
												<svg viewBox="0 0 20 20" fill="currentColor" class="ml-px size-2.5"><path d="M5 3.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 5 3.5Z" /></svg>
											{/if}
										</button>
									{/if}
								{/if}
							</div>
						{/if}
					{/if}
					{#if i === receiptAt}
						{#key m.status}
							<p in:fade={{ duration: 250 }} class="mt-1 mr-1 text-right text-[11px] text-black/50 dark:text-white/55">
								{#if m.status === 'read' && m.readAt}
									<span class="font-semibold">Read</span> {time(m.readAt)}
								{:else}
									Delivered
								{/if}
							</p>
						{/key}
					{/if}
				{/each}
			</div>
		</main>

		<form onsubmit={send} class={['absolute inset-x-4 bottom-3', blank && 'invisible']}>
			<LiquidGlass
				source={scroller}
				hoverable={false}
				class="mx-auto flex max-w-3xl items-end gap-2 rounded-full pr-[3px] pl-4"
			>
				<!-- One line is 36px tall (8 + 20 + 8), the same as the 26px send button plus a 5px inset. -->
				<textarea
					bind:value={input}
					onkeydown={onKeydown}
					rows="1"
					placeholder="Message"
					class="field-sizing-content max-h-40 flex-1 resize-none bg-transparent py-2 text-[15px] leading-5 outline-none placeholder:text-black/40 dark:placeholder:text-white/40"
				></textarea>
				{#if input.trim()}
					<button
						type="submit"
						disabled={busy}
						aria-label="Send"
						class="my-[5px] mr-0.5 flex size-[26px] shrink-0 items-center justify-center rounded-full bg-linear-to-b from-[#4aa3ff] to-[#007aff] text-white disabled:opacity-40 dark:from-[#4fa8ff] dark:to-[#0a84ff]"
					>
						<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" class="size-3.5">
							<path d="M10 16V4m0 0-5 5m5-5 5 5" stroke-linecap="round" stroke-linejoin="round" />
						</svg>
					</button>
				{/if}
			</LiquidGlass>
		</form>
	</section>

	<!-- Story calendar: time, where she is, the relationship, promises and diary (calendar.ts calendarView).
	     iOS-style inset grouped lists on the gray of the left bar. An overlay on small screens. -->
	{#if showCalendar && data.calendar}
		{@const cal = data.calendar}
		<aside
			aria-label="Story calendar"
			class="fixed inset-0 z-30 flex flex-col bg-[#ececec] md:static md:z-auto md:w-80 md:shrink-0 dark:bg-[#323232]"
		>
			<div class="flex justify-end px-3 pt-3">
				<button
					type="button"
					onclick={() => setCalendarOpen(false)}
					aria-label="Close"
					class="flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/5 text-black/55 hover:bg-black/10 hover:text-black/80 dark:bg-white/10 dark:text-white/60 dark:hover:bg-white/15 dark:hover:text-white/85"
				>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" class="size-3">
						<path d="M5 5l10 10M15 5 5 15" stroke-linecap="round" />
					</svg>
				</button>
			</div>
			<div class="flex-1 overflow-y-auto px-4 pb-8">
				<div class="px-1">
					<div class="text-[52px] leading-none font-extralight tracking-tight text-black/90 tabular-nums dark:text-white/95">
						{cal.time}
					</div>
					<div class="mt-2 text-[17px] font-semibold">{cal.date}</div>
					<div class="text-[13px] text-black/50 dark:text-white/50">{cal.line}</div>
				</div>

				{@render group('Now', [
					['Place', cal.now.place],
					['Talking', cal.now.contact],
					['Mood', cal.now.mood],
					['Hunger', cal.now.hunger],
					['Energy', cal.now.energy],
					['Bath', cal.now.fresh]
				])}

				<h2 class={heading}>Relationship</h2>
				<div class={card}>
					<div class="px-4 py-3">
						<div class="text-[17px] font-semibold {cal.relationship.dating ? 'text-[#ff2d55] dark:text-[#ff375f]' : ''}">
							{cal.relationship.stage}
						</div>
						<div class="mt-0.5 text-[13px] leading-snug text-black/55 dark:text-white/55">{cal.relationship.about}</div>
					</div>
					{#if cal.relationship.next}
						{@render field('Next', cal.relationship.next)}
					{/if}
					{@render field('Trust', cal.relationship.trust)}
				</div>

				{#if cal.plans.length}
					<h2 class={heading}>Coming up</h2>
					<ul class={card}>
						{#each cal.plans as p, i (i)}
							<li class={[item, i > 0 && line]}>
								<div class="text-[15px] leading-snug">{p.what}</div>
								<div class={['text-[13px]', p.missed ? 'text-[#ff3b30] dark:text-[#ff453a]' : 'text-black/50 dark:text-white/50']}>
									{p.missed ? `Missed · ${p.when}` : p.when}
								</div>
							</li>
						{/each}
					</ul>
				{/if}

				{#if cal.moments.length}
					<h2 class={heading}>Moments</h2>
					<ul class={card}>
						{#each cal.moments as m, i (i)}
							<li class={[item, i > 0 && line]}>
								<div class="text-[15px] leading-snug">{m.what}</div>
								<div class={['text-[13px]', m.anniversary ? 'text-[#007aff] dark:text-[#0a84ff]' : 'text-black/50 dark:text-white/50']}>
									{m.when}
								</div>
							</li>
						{/each}
					</ul>
				{/if}

				{#if cal.days.length}
					<h2 class={heading}>Recently</h2>
					<div class={card}>
						{#each cal.days as d, i (i)}
							<div class={[item, i > 0 && line]}>
								<div class="text-[13px] font-semibold text-black/50 dark:text-white/50">{d.label}</div>
								<ul class="mt-1 flex flex-col gap-1">
									{#each d.events as e, j (j)}
										<li class="flex gap-3 text-[15px] leading-snug">
											<span class="w-10 shrink-0 text-black/40 tabular-nums dark:text-white/40">{e.time}</span>
											<span>{e.text}</span>
										</li>
									{/each}
								</ul>
							</div>
						{/each}
					</div>
				{/if}
			</div>
		</aside>
	{/if}
</div>

<!-- The right bar's pieces: an inset grouped card, its gray heading, a label-value row with a hairline above. -->
{#snippet field(label: string, value: string)}
	<div class="ml-4 flex items-baseline justify-between gap-4 border-t border-black/10 py-2.5 pr-4 text-[15px] dark:border-white/10">
		<span class="shrink-0">{label}</span>
		<span class="min-w-0 text-right text-black/50 dark:text-white/55">{value}</span>
	</div>
{/snippet}

{#snippet group(title: string, rows: [string, string][])}
	<h2 class={heading}>{title}</h2>
	<div class={card}>
		{#each rows as [label, value], i (label)}
			{#if i === 0}
				<div class="flex items-baseline justify-between gap-4 px-4 py-2.5 text-[15px]">
					<span class="shrink-0">{label}</span>
					<span class="min-w-0 text-right text-black/50 dark:text-white/55">{value}</span>
				</div>
			{:else}
				{@render field(label, value)}
			{/if}
		{/each}
	</div>
{/snippet}

<svelte:window onkeydown={(e) => e.key === 'Escape' && showCalendar && setCalendarOpen(false)} />
