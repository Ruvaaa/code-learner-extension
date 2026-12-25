import { escapeHtml } from './html';

function isAllowedLink(href: string): boolean {
    try {
        return ['http:', 'https:', 'mailto:'].includes(new URL(href).protocol);
    } catch {
        return false;
    }
}

export async function renderSafeMarkdown(markdown: string): Promise<string> {
    const { marked, Renderer } = await import('marked');
    const renderer = new Renderer();

    renderer.html = ({ text }) => escapeHtml(text);
    const renderTable = renderer.table.bind(renderer);
    renderer.table = token => `<div class="markdown-table-wrap">${renderTable(token)}</div>`;
    renderer.link = ({ href, title, tokens }) => {
        const label = renderer.parser.parseInline(tokens);
        if (!isAllowedLink(href)) {
            return label;
        }

        const safeTitle = title ? ` title="${escapeHtml(title)}"` : '';
        return `<a href="${escapeHtml(href)}"${safeTitle} rel="noreferrer">${label}</a>`;
    };
    renderer.image = ({ text }) => escapeHtml(text);

    return await marked.parse(markdown, { renderer });
}
