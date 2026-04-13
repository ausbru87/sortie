<script lang="ts">
	import { marked } from 'marked';
	import { onMount } from 'svelte';

	let { content }: { content: string } = $props();

	let container: HTMLDivElement;

	// Configure marked
	const renderer = new marked.Renderer();

	renderer.heading = ({ text, depth }: { text: string; depth: number }) => {
		const id = text
			.toLowerCase()
			.replace(/<[^>]*>/g, '')
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '');
		return `<h${depth} id="${id}" class="section-h${depth}">${text}</h${depth}>`;
	};

	renderer.link = ({ href, text }: { href: string; text: string }) => {
		return `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
	};

	renderer.table = ({ header, rows }: { header: Array<{ text: string; header: boolean; align: string | null }>; rows: Array<Array<{ text: string; header: boolean; align: string | null }>> }) => {
		const thead = '<tr>' + header.map((c) => `<th${c.align ? ` style="text-align:${c.align}"` : ''}>${c.text}</th>`).join('') + '</tr>';
		const tbody = rows.map((row) => '<tr>' + row.map((c) => `<td${c.align ? ` style="text-align:${c.align}"` : ''}>${c.text}</td>`).join('') + '</tr>').join('');
		return `<div class="table-wrap"><table><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>`;
	};

	renderer.code = ({ text, lang }: { text: string; lang?: string }) => {
		if (lang === 'mermaid') {
			return `<pre class="mermaid">${text}</pre>`;
		}
		return `<pre class="code-block"><code class="lang-${lang || 'text'}">${text}</code></pre>`;
	};

	marked.setOptions({
		renderer,
		breaks: false,
		gfm: true
	});

	let html = $derived(marked.parse(content) as string);

	async function initMermaid() {
		if (!container) return;
		const mermaidEls = container.querySelectorAll('pre.mermaid');
		if (mermaidEls.length === 0) return;

		const mermaid = (await import('mermaid')).default;

		const theme = document.documentElement.getAttribute('data-theme') || 'dark';
		const mermaidThemes: Record<string, object> = {
			dark: {
				theme: 'dark',
				themeVariables: {
					darkMode: true,
					background: '#0d1117',
					primaryColor: '#1f6feb',
					primaryTextColor: '#e6edf3',
					primaryBorderColor: '#30363d',
					lineColor: '#8b949e',
					secondaryColor: '#161b22',
					tertiaryColor: '#21262d',
					nodeTextColor: '#e6edf3',
					fontFamily:
						"-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
					fontSize: '13px'
				}
			},
			light: {
				theme: 'default',
				themeVariables: {
					darkMode: false,
					background: '#ffffff',
					primaryColor: '#0969da',
					primaryTextColor: '#1f2328',
					primaryBorderColor: '#d0d7de',
					lineColor: '#656d76',
					secondaryColor: '#f6f8fa',
					tertiaryColor: '#eaeef2',
					nodeTextColor: '#1f2328',
					fontFamily:
						"-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
					fontSize: '13px'
				}
			},
			andromeda: {
				theme: 'dark',
				themeVariables: {
					darkMode: true,
					background: '#23262E',
					primaryColor: '#00e8c6',
					primaryTextColor: '#D5CED9',
					primaryBorderColor: '#3D4352',
					lineColor: '#746f77',
					secondaryColor: '#2b303b',
					tertiaryColor: '#363c49',
					nodeTextColor: '#D5CED9',
					fontFamily:
						"-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
					fontSize: '13px'
				}
			}
		};

		const cfg = mermaidThemes[theme] || mermaidThemes.dark;
		mermaid.initialize({
			startOnLoad: false,
			...cfg,
			flowchart: { htmlLabels: true, curve: 'basis', padding: 12 },
			securityLevel: 'loose'
		});

		for (const el of mermaidEls) {
			const src = el.textContent?.trim() || '';
			const rid = 'mermaid-' + Math.random().toString(36).slice(2, 10);
			try {
				const { svg } = await mermaid.render(rid, src);
				el.innerHTML = svg;
			} catch (e: unknown) {
				const msg = e instanceof Error ? e.message : String(e);
				el.innerHTML = `<div style="color:var(--red);padding:16px;">Mermaid render error: ${msg}</div>`;
			}
		}
	}

	onMount(() => {
		initMermaid();
	});

	// Re-render mermaid when content changes
	$effect(() => {
		// Track html changes
		void html;
		// Wait for DOM update
		requestAnimationFrame(() => initMermaid());
	});
</script>

<div class="markdown-body" bind:this={container}>
	{@html html}
</div>

<style>
	.markdown-body :global(.section-h1) {
		font-size: 28px;
		font-weight: 700;
		margin: 0 0 8px;
		padding-bottom: 8px;
		border-bottom: 1px solid var(--border);
	}
	.markdown-body :global(.section-h2) {
		font-size: 22px;
		font-weight: 600;
		margin: 32px 0 12px;
		padding-bottom: 6px;
		border-bottom: 1px solid var(--border);
	}
	.markdown-body :global(.section-h3) {
		font-size: 17px;
		font-weight: 600;
		margin: 24px 0 8px;
	}
	.markdown-body :global(p) {
		margin: 8px 0;
		font-size: 14px;
	}
	.markdown-body :global(strong) {
		font-weight: 600;
	}
	.markdown-body :global(em) {
		color: var(--text-muted);
	}
	.markdown-body :global(ul),
	.markdown-body :global(ol) {
		margin: 8px 0;
		padding-left: 24px;
		font-size: 14px;
	}
	.markdown-body :global(li) {
		margin: 4px 0;
	}
	.markdown-body :global(.table-wrap) {
		overflow-x: auto;
		margin: 12px 0;
	}
	.markdown-body :global(.code-block) {
		background: var(--code-bg);
		border: 1px solid var(--border);
		border-radius: 8px;
		padding: 16px;
		overflow-x: auto;
		margin: 12px 0;
		line-height: 1.5;
	}
	.markdown-body :global(.code-block code) {
		background: none;
		border: none;
		padding: 0;
		color: var(--text);
		font-size: 12px;
	}
	.markdown-body :global(.mermaid) {
		padding: 24px;
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 8px;
		min-height: 100px;
		display: flex;
		justify-content: center;
		overflow-x: auto;
		margin: 12px 0;
	}
	.markdown-body :global(.mermaid svg) {
		max-width: 100%;
	}
</style>
