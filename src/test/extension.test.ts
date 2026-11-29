import * as assert from 'assert';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
import {
	combineConceptualModelResponse,
	parseMermaidFlowchart,
	renderMermaidFlowchart
} from '../flowchart';
import { escapeHtml } from '../html';
import { renderSafeMarkdown } from '../safeMarkdown';
import { CodeLearnerViewProvider } from '../extension';

function createTestSecrets(value: string | undefined): vscode.SecretStorage {
	const changes = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
	return {
		keys: async () => [],
		get: async () => value,
		store: async () => {},
		delete: async () => {},
		onDidChange: changes.event
	};
}
// import * as myExtension from '../../extension';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});

	test('parses a beginner-friendly project flow and branch labels', () => {
		const chart = parseMermaidFlowchart([
			'```mermaid',
			'flowchart TD',
			'Start[Program starts] --> Input[Enter two numbers]',
			'Input --> Check{Valid input?}',
			'Check -->|Yes| Calculate[Calculate result]',
			'```'
		].join('\n'));

		assert.ok(chart);
		assert.deepStrictEqual(chart.nodes.map(node => node.label), [
			'Program starts',
			'Enter two numbers',
			'Valid input?',
			'Calculate result'
		]);
		assert.deepStrictEqual(chart.edges[2], {
			from: 'Check',
			to: 'Calculate',
			label: 'Yes'
		});
	});

	test('renders diagram labels as escaped SVG text', () => {
		const svg = renderMermaidFlowchart([
			'```mermaid',
			'flowchart TD',
			'Start[Input & validate] --> Result[Show <result>]',
			'```'
		].join('\n'));

		assert.ok(svg);
		assert.match(svg, /Input &amp; validate/);
		assert.match(svg, /Show &lt;result&gt;/);
	});

	test('does not treat non-flowchart text as a diagram', () => {
		assert.strictEqual(renderMermaidFlowchart('No chart was generated.'), undefined);
	});

	test('reassembles the proxy explanation and separate Mermaid response field', () => {
		const response = combineConceptualModelResponse(
			'### Flow Overview\nThe program calculates a result.',
			'graph TD\nA["User Input"] --> B["Calculate"]'
		);

		assert.ok(response.startsWith('```mermaid\ngraph TD'));
		assert.ok(response.endsWith('The program calculates a result.'));
		assert.ok(renderMermaidFlowchart(response));
	});

	test('escapes code before inserting it into HTML', () => {
		assert.strictEqual(escapeHtml('</code><script>alert("x")</script>'), '&lt;/code&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
	});

	test('renders markdown without raw HTML, unsafe links, or remote images', async () => {
		const html = await renderSafeMarkdown([
			'<script>alert(1)</script>',
			'[unsafe](javascript:alert(1))',
			'[safe](https://example.com)',
			'![tracking image](https://example.com/image.png)'
		].join('\n\n'));

		assert.doesNotMatch(html, /<script>/i);
		assert.match(html, /&lt;script&gt;/i);
		assert.doesNotMatch(html, /href="javascript:/i);
		assert.match(html, /href="https:\/\/example\.com"/i);
		assert.doesNotMatch(html, /<img\b/i);
		assert.match(html, /tracking image/);
	});

	test('uses a stored BYOK key and includes full-file context in provider requests', async () => {
		const originalFetch = globalThis.fetch;
		let requestUrl = '';
		let requestInit: RequestInit | undefined;

		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			requestUrl = String(input);
			requestInit = init;
			return new Response(JSON.stringify({
				choices: [{ message: { content: 'Explanation' } }]
			}), { status: 200 });
		};

		try {
			const provider = new CodeLearnerViewProvider(vscode.Uri.file('.'), createTestSecrets('test-api-key'));
			await provider.handleExplainCode('print(total)', 'python', 'total = 1\nprint(total)');

			assert.match(requestUrl, /api\.groq\.com/);
			assert.strictEqual(new Headers(requestInit?.headers).get('Authorization'), 'Bearer test-api-key');
			const body = JSON.parse(String(requestInit?.body)) as {
				messages: Array<{ content: string }>;
			};
			assert.match(body.messages[1].content, /Full file context:\ntotal = 1\nprint\(total\)/);
			assert.match(body.messages[1].content, /Code:\nprint\(total\)/);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test('uses the serverless proxy when no BYOK key is stored', async () => {
		const originalFetch = globalThis.fetch;
		let requestUrl = '';
		let requestInit: RequestInit | undefined;
		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			requestUrl = String(input);
			requestInit = init;
			return new Response(JSON.stringify({
				result: 'Explanation',
				mermaid: 'graph TD\nA["Start"] --> B["Finish"]'
			}), { status: 200 });
		};

		try {
			const provider = new CodeLearnerViewProvider(vscode.Uri.file('.'), createTestSecrets(undefined));
			await provider.handleGenerateConceptualModel('print(1)', 'python');

			assert.match(requestUrl, /vercel\.app\/api\/explain$/);
			assert.strictEqual(new Headers(requestInit?.headers).get('Authorization'), null);
			const body = JSON.parse(String(requestInit?.body)) as Record<string, unknown>;
			assert.deepStrictEqual(Object.keys(body).sort(), ['code', 'languageId', 'mode', 'snippet']);
			assert.strictEqual(body.mode, 'conceptual_model');
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
