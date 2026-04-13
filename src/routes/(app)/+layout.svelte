<script lang="ts">
	import { page } from '$app/stores';
	import { theme, setTheme } from '$lib/stores/theme';

	let { data, children } = $props();

	let sidebarOpen = $state(false);

	function isActive(path: string): boolean { return $page.url.pathname === path; }
	function isActivePrefix(prefix: string): boolean { return $page.url.pathname.startsWith(prefix); }
	function navClick() { sidebarOpen = false; }

	const themes = [
		{ key: 'dark' as const, label: 'D', bg: '#0d1117', color: '#8b949e' },
		{ key: 'light' as const, label: 'L', bg: '#f6f8fa', color: '#656d76' },
		{ key: 'andromeda' as const, label: 'A', bg: '#23262E', color: '#00e8c6' }
	];
</script>

<!-- Mobile top bar -->
<div class="mobile-bar">
	<button class="hamburger" onclick={() => (sidebarOpen = !sidebarOpen)} aria-label="Menu">
		<span class="bar"></span><span class="bar"></span><span class="bar"></span>
	</button>
	<a href="/" class="mobile-brand">sortie</a>
	<div class="theme-switcher">
		{#each themes as t}
			<button class="theme-btn" class:active={$theme === t.key} style="background: {t.bg}; color: {t.color}" onclick={() => setTheme(t.key)} title={t.key}>{t.label}</button>
		{/each}
	</div>
</div>

<!-- Overlay -->
{#if sidebarOpen}
	<button class="sidebar-overlay" onclick={() => (sidebarOpen = false)} aria-label="Close menu"></button>
{/if}

<div class="app-layout">
	<nav class="sidebar" class:open={sidebarOpen}>
		<div class="sidebar-title">
			<a href="/" class="brand-link" onclick={navClick}>sortie</a>
			<div class="theme-switcher desktop-only">
				{#each themes as t}
					<button class="theme-btn" class:active={$theme === t.key} style="background: {t.bg}; color: {t.color}" onclick={() => setTheme(t.key)} title={t.key}>{t.label}</button>
				{/each}
			</div>
		</div>

		<!-- Overview -->
		<div class="nav-section">
			<a href="/" class="nav-item project-nav" class:active={isActive('/')} onclick={navClick}>
				<span class="nav-icon">~</span>Dashboard
			</a>
			<a href="/projects" class="nav-item project-nav" class:active={isActive('/projects')} onclick={navClick}>
				<span class="nav-icon">+</span>All Projects
			</a>
		</div>

		<div class="section-divider"></div>

		<!-- Projects -->
		<div class="nav-section projects-section">
			<div class="section-header">Projects</div>
			{#each data.projects as project}
				<a
					href="/projects/{project.id}/board"
					class="nav-item project-nav"
					class:active={isActivePrefix(`/projects/${project.id}`)}
					onclick={navClick}
				>
					<span class="nav-icon">{project.status === 'archived' ? '-' : '>'}</span>{project.name}
				</a>
			{/each}
			{#if data.projects.length === 0}
				<div class="nav-empty">No projects yet</div>
			{/if}
		</div>
	</nav>

	<main class="main-content">
		{@render children()}
	</main>
</div>

<style>
	/* Mobile top bar */
	.mobile-bar {
		display: none;
		position: fixed; top: 0; left: 0; right: 0; z-index: 20;
		height: 48px; padding: 0 12px;
		background: var(--bg-surface); border-bottom: 1px solid var(--border);
		align-items: center; gap: 12px;
	}
	.hamburger {
		display: flex; flex-direction: column; gap: 4px;
		padding: 8px; background: none; border: none; cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	.hamburger .bar { width: 18px; height: 2px; background: var(--text); border-radius: 1px; }
	.mobile-brand {
		font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;
		color: var(--text); text-decoration: none; flex: 1;
	}
	.sidebar-overlay {
		display: none; position: fixed; inset: 0; z-index: 14;
		background: rgba(0,0,0,0.5); border: none; cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}

	.app-layout { display: flex; min-height: 100vh; }

	/* Sidebar */
	.sidebar {
		width: var(--sidebar-w); min-width: var(--sidebar-w);
		background: var(--bg-surface); border-right: 1px solid var(--border);
		position: fixed; top: 0; left: 0; bottom: 0;
		overflow-y: auto; z-index: 15;
		display: flex; flex-direction: column;
		-webkit-overflow-scrolling: touch;
	}
	.sidebar-title {
		font-size: 14px; font-weight: 700; color: var(--text);
		padding: 12px 16px; letter-spacing: 0.5px; text-transform: uppercase;
		border-bottom: 1px solid var(--border);
		display: flex; align-items: center; justify-content: space-between;
	}
	.brand-link { color: var(--text); text-decoration: none; }
	.brand-link:hover { color: var(--accent); text-decoration: none; }

	.theme-switcher { display: flex; gap: 4px; }
	.theme-btn {
		width: 28px; height: 28px; border-radius: 4px; border: 1px solid var(--border);
		font-size: 10px; font-weight: 700; cursor: pointer; transition: all 0.12s;
		font-family: inherit; line-height: 1;
		-webkit-tap-highlight-color: transparent;
	}
	.theme-btn:hover { border-color: var(--accent); }
	.theme-btn.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }

	.nav-section { padding: 4px 0; }
	.section-header {
		font-size: 10px; font-weight: 700; color: var(--text-muted);
		padding: 12px 16px 6px; text-transform: uppercase; letter-spacing: 1px;
	}
	.section-divider { height: 1px; background: var(--border); margin: 4px 16px; }

	.nav-item {
		display: flex; align-items: center; gap: 6px;
		padding: 8px 16px; min-height: 40px;
		color: var(--text-muted); text-decoration: none; font-size: 13px;
		border-left: 3px solid transparent; transition: all 0.15s;
		-webkit-tap-highlight-color: transparent;
	}
	.nav-item:hover { color: var(--text); background: var(--bg-hover); text-decoration: none; }
	.nav-item.active { color: var(--accent); border-left-color: var(--accent); background: var(--accent-dim); font-weight: 600; }
	.project-nav { font-weight: 500; }
	.nav-icon {
		display: inline-flex; align-items: center; justify-content: center;
		width: 20px; font-weight: 700; font-family: monospace; color: var(--text-muted); font-size: 12px;
	}
	.nav-item.active .nav-icon { color: var(--accent); }

	.projects-section { flex: 1; overflow-y: auto; min-height: 0; }
	.nav-empty { padding: 8px 16px; color: var(--text-muted); font-size: 12px; font-style: italic; }

	.main-content { margin-left: var(--sidebar-w); flex: 1; min-width: 0; }
	.desktop-only { display: flex; }

	/* Tablet */
	@media (max-width: 1024px) {
		:root { --sidebar-w: 240px; }
	}

	/* Mobile */
	@media (max-width: 768px) {
		.mobile-bar { display: flex; }
		.sidebar-overlay { display: block; }
		.desktop-only { display: none !important; }

		.sidebar {
			transform: translateX(-100%);
			transition: transform 0.25s ease;
			width: 280px; min-width: 280px;
			top: 0; padding-top: 0;
		}
		.sidebar.open { transform: translateX(0); }

		.main-content {
			margin-left: 0;
			padding-top: 48px;
		}
	}
</style>
