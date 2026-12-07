<script lang="ts">
	import './layout.css';
	import favicon from '#lib/assets/favicon.svg';
	import Locked from '#lib/components/Locked.svelte';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();
</script>

<svelte:head>
	{#if data.locked}
		<title>bots.ariyanto.cloud | 522: Connection timed out</title>
	{:else}
		<link rel="icon" href={favicon} />
	{/if}
</svelte:head>

{#if data.locked}
	<Locked data={data.locked} />
{:else}
	{@render children()}
{/if}
