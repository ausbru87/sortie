<script lang="ts">
	import '$lib/styles/global.css';
	import { browser } from '$app/environment';
	import { setTheme } from '$lib/stores/theme';

	let { children } = $props();

	if (browser) {
		const stored = localStorage.getItem('sortie-theme') as 'dark' | 'light' | 'andromeda' | null;
		if (stored) setTheme(stored);
	}
</script>

{@render children()}
