import { writable } from 'svelte/store';
import { browser } from '$app/environment';

type Theme = 'dark' | 'light' | 'andromeda';

const stored = browser ? (localStorage.getItem('sortie-theme') as Theme) || 'dark' : 'dark';
export const theme = writable<Theme>(stored);

export function setTheme(t: Theme) {
	theme.set(t);
	if (browser) {
		document.documentElement.setAttribute('data-theme', t);
		localStorage.setItem('sortie-theme', t);
	}
}
