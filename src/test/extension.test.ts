import * as assert from 'assert';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
import { AnalyticsClient } from '../analytics';
import {
	combineConceptualModelResponse,
	parseMermaidFlowchart,
	renderMermaidFlowchart
} from '../flowchart';
import { escapeHtml } from '../html';
import { discoverProviderModels, getModelsEndpoint, parseModelIds } from '../modelDiscovery';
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

function createAnalyticsStorage() {
	const values = new Map<string, unknown>();
	return {
		values,
		get<T>(key: string): T | undefined {
			return values.get(key) as T | undefined;
		},
		async update(key: string, value: unknown): Promise<void> {
			if (value === undefined) {
				values.delete(key);
			} else {
				values.set(key, value);
			}
		}
	};
}
// import * as myExtension from '../../extension';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});

	test('discovers accessible models through OpenAI-compatible model endpoints', async () => {
		assert.strictEqual(
			getModelsEndpoint('https://api.groq.com/openai/v1/chat/completions'),
			'https://api.groq.com/openai/v1/models'
		);
		assert.deepStrictEqual(parseModelIds({
			data: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-a' }, {}]
		}), ['model-a', 'model-b']);

		let requestUrl = '';
		let requestInit: RequestInit | undefined;
		const models = await discoverProviderModels({
			endpoint: 'https://api.groq.com/openai/v1/chat/completions',
			apiKey: 'test-secret',
			header: 'Authorization',
			prefix: 'Bearer ',
			fetcher: async (input, init) => {
				requestUrl = String(input);
				requestInit = init;
				return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-oss-120b' }] }), { status: 200 });
			}
		});

		assert.strictEqual(requestUrl, 'https://api.groq.com/openai/v1/models');
		assert.strictEqual(new Headers(requestInit?.headers).get('Authorization'), 'Bearer test-secret');
		assert.deepStrictEqual(models, ['openai/gpt-oss-120b']);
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

	test('wraps markdown tables so sidebar styles can contain wide content', async () => {
		const html = await renderSafeMarkdown([
			'| Group | Details |',
			'| --- | --- |',
			'| Training | A long explanation that should wrap inside the table cell. |'
		].join('\n'));

		assert.match(html, /<div class="markdown-table-wrap"><table>/);
		assert.match(html, /<td>A long explanation that should wrap inside the table cell\.<\/td>/);
	});

	test('sends allowlisted analytics events with a persisted anonymous installation ID', async () => {
		const storage = createAnalyticsStorage();
		const payloads: Array<Record<string, unknown>> = [];
		const clients: AnalyticsClient[] = [];
		const createClient = () => new AnalyticsClient(storage, {
			version: '0.1.8',
			endpoint: 'https://analytics.example.test/api/analytics',
			isEnabled: () => true,
			fetcher: async (_input, init) => {
				payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return new Response(null, { status: 202 });
			}
		});
		const createTrackedClient = () => {
			const client = createClient();
			clients.push(client);
			return client;
		};

		try {
			const first = createTrackedClient();
			await first.record('extension_activated');
			await first.flush();
			const second = createTrackedClient();
			await second.record('flowchart_generated');
			await second.flush();

			assert.strictEqual(payloads.length, 2);
			const firstPayload = payloads[0] as {
				installationId: string;
				extensionVersion: string;
				events: Array<Record<string, unknown>>;
			};
			const secondPayload = payloads[1] as { installationId: string };
			assert.match(firstPayload.installationId, /^[0-9a-f-]{36}$/i);
			assert.strictEqual(firstPayload.installationId, secondPayload.installationId);
			assert.strictEqual(firstPayload.extensionVersion, '0.1.8');
			assert.deepStrictEqual(Object.keys(firstPayload).sort(), ['events', 'extensionVersion', 'installationId']);
			assert.deepStrictEqual(Object.keys(firstPayload.events[0]).sort(), ['name', 'timestamp']);
			assert.strictEqual(firstPayload.events[0].name, 'extension_activated');
			assert.doesNotMatch(JSON.stringify(payloads), /source code|api-key|prompt|workspace/i);
		} finally {
			clients.forEach(client => client.dispose());
		}
	});

	test('keeps failed batches bounded and retries without propagating analytics errors', async () => {
		let attempts = 0;
		const analytics = new AnalyticsClient(createAnalyticsStorage(), {
			version: '0.1.8',
			isEnabled: () => true,
			fetcher: async () => {
				attempts++;
				if (attempts === 1) {
					throw new Error('offline');
				}
				return new Response(null, { status: 202 });
			}
		});

		try {
			await analytics.record('managed_api_used');
			await analytics.flush();
			await analytics.flush();
			await analytics.flush();
			assert.strictEqual(attempts, 2);
		} finally {
			analytics.dispose();
		}
	});

	test('opt-out clears the local ID and queued events before any send', async () => {
		const storage = createAnalyticsStorage();
		let enabled = true;
		let fetchCalls = 0;
		const analytics = new AnalyticsClient(storage, {
			version: '0.1.8',
			isEnabled: () => enabled,
			fetcher: async () => {
				fetchCalls++;
				return new Response(null, { status: 202 });
			}
		});

		try {
			await analytics.record('extension_activated');
			assert.ok(storage.values.has('codeLearner.analytics.installationId'));
			enabled = false;
			await analytics.onConfigurationChanged();
			await analytics.flush();

			assert.strictEqual(fetchCalls, 0);
			assert.strictEqual(storage.values.has('codeLearner.analytics.installationId'), false);
		} finally {
			analytics.dispose();
		}
	});

	test('uses a stored BYOK key and includes full-file context in provider requests', async function () {
		this.timeout(10000);
		const configuration = vscode.workspace.getConfiguration('codeLearner');
		const previousProvider = configuration.inspect<string>('provider')?.globalValue;
		const previousModel = configuration.inspect<string>('model')?.globalValue;
		const originalFetch = globalThis.fetch;
		let providerRequest: { url: string; init?: RequestInit } | undefined;
		const analyticsPayloads: Array<{ events: Array<{ name: string }> }> = [];
		const analytics = new AnalyticsClient(createAnalyticsStorage(), {
			version: '0.1.8',
			isEnabled: () => true,
			fetcher: async (_input, init) => {
				analyticsPayloads.push(JSON.parse(String(init?.body)) as { events: Array<{ name: string }> });
				return new Response(null, { status: 202 });
			}
		});

		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes('api.groq.com')) {
				providerRequest = { url, init };
			}
			return new Response(JSON.stringify({
				choices: [{ message: { content: 'Explanation' } }]
			}), { status: 200 });
		};

		try {
			await Promise.all([
				configuration.update('provider', 'groq', vscode.ConfigurationTarget.Global),
				configuration.update('model', 'openai/gpt-oss-120b', vscode.ConfigurationTarget.Global)
			]);
			const provider = new CodeLearnerViewProvider(vscode.Uri.file('.'), createTestSecrets('test-api-key'), analytics);
			await provider.handleExplainCode('print(total)', 'python', 'total = 1\nprint(total)');
			await new Promise<void>(resolve => setImmediate(resolve));
			await analytics.flush();

			assert.ok(providerRequest);
			assert.match(providerRequest.url, /api\.groq\.com/);
			assert.strictEqual(new Headers(providerRequest.init?.headers).get('Authorization'), 'Bearer test-api-key');
			const body = JSON.parse(String(providerRequest.init?.body)) as {
				model: string;
				messages: Array<{ content: string }>;
			};
			assert.strictEqual(body.model, 'openai/gpt-oss-120b');
			assert.match(body.messages[1].content, /Full file context:\ntotal = 1\nprint\(total\)/);
			assert.match(body.messages[1].content, /Code:\nprint\(total\)/);
			const eventNames = analyticsPayloads.flatMap(payload => payload.events.map(event => event.name));
			assert.deepStrictEqual(eventNames.sort(), [
				'byok_api_used', 'code_explanation_requested', 'explanation_requested'
			]);
			assert.doesNotMatch(JSON.stringify(analyticsPayloads), /test-api-key|print\(total\)|total = 1/);
		} finally {
			analytics.dispose();
			globalThis.fetch = originalFetch;
			await Promise.all([
				configuration.update('provider', previousProvider, vscode.ConfigurationTarget.Global),
				configuration.update('model', previousModel, vscode.ConfigurationTarget.Global)
			]);
		}
	});

	test('supports a custom OpenAI-compatible endpoint and API key header', async function () {
		this.timeout(10000);
		const configuration = vscode.workspace.getConfiguration('codeLearner');
		const settings = ['provider', 'endpoint', 'model', 'apiKeyHeader', 'apiKeyPrefix'] as const;
		const previousValues = Object.fromEntries(
			settings.map(setting => [setting, configuration.inspect(setting)?.globalValue])
		);
		const originalFetch = globalThis.fetch;
		let requestUrl = '';
		let requestInit: RequestInit | undefined;

		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			requestUrl = String(input);
			requestInit = init;
			return new Response(JSON.stringify({
				choices: [{ message: { content: 'Custom provider explanation' } }]
			}), { status: 200 });
		};

		try {
			await Promise.all([
				configuration.update('provider', 'custom', vscode.ConfigurationTarget.Global),
				configuration.update('endpoint', 'https://custom.example/v1/chat/completions', vscode.ConfigurationTarget.Global),
				configuration.update('model', 'custom-model', vscode.ConfigurationTarget.Global),
				configuration.update('apiKeyHeader', 'x-api-key', vscode.ConfigurationTarget.Global),
				configuration.update('apiKeyPrefix', '', vscode.ConfigurationTarget.Global)
			]);

			const provider = new CodeLearnerViewProvider(vscode.Uri.file('.'), createTestSecrets('custom-test-key'));
			await provider.handleExplainCode('print(1)', 'python', 'print(1)');

			assert.strictEqual(requestUrl, 'https://custom.example/v1/chat/completions');
			assert.strictEqual(new Headers(requestInit?.headers).get('x-api-key'), 'custom-test-key');
			const body = JSON.parse(String(requestInit?.body)) as { model: string };
			assert.strictEqual(body.model, 'custom-model');
		} finally {
			globalThis.fetch = originalFetch;
			await Promise.all(settings.map(setting => configuration.update(
				setting,
				previousValues[setting],
				vscode.ConfigurationTarget.Global
			)));
		}
	});

	test('rejects remote HTTP BYOK endpoints but permits loopback HTTP', async function () {
		this.timeout(10000);
		const configuration = vscode.workspace.getConfiguration('codeLearner');
		const settings = ['provider', 'endpoint', 'model'] as const;
		const previousValues = Object.fromEntries(
			settings.map(setting => [setting, configuration.inspect(setting)?.globalValue])
		);
		const originalFetch = globalThis.fetch;
		const requestUrls: string[] = [];
		globalThis.fetch = async (input: RequestInfo | URL) => {
			requestUrls.push(String(input));
			return new Response(JSON.stringify({
				choices: [{ message: { content: 'Local provider explanation' } }]
			}), { status: 200 });
		};

		try {
			await Promise.all([
				configuration.update('provider', 'custom', vscode.ConfigurationTarget.Global),
				configuration.update('endpoint', 'http://api.example/v1/chat/completions', vscode.ConfigurationTarget.Global),
				configuration.update('model', 'custom-model', vscode.ConfigurationTarget.Global)
			]);
			const provider = new CodeLearnerViewProvider(vscode.Uri.file('.'), createTestSecrets('custom-test-key'));
			await provider.handleExplainCode('print(1)', 'python', 'print(1)');
			assert.deepStrictEqual(requestUrls, []);

			await configuration.update('endpoint', 'http://127.0.0.1:1234/v1/chat/completions', vscode.ConfigurationTarget.Global);
			await provider.handleExplainCode('print(1)', 'python', 'print(1)');
			assert.deepStrictEqual(requestUrls, ['http://127.0.0.1:1234/v1/chat/completions']);
		} finally {
			globalThis.fetch = originalFetch;
			await Promise.all(settings.map(setting => configuration.update(
				setting,
				previousValues[setting],
				vscode.ConfigurationTarget.Global
			)));
		}
	});

	test('uses the serverless proxy when no BYOK key is stored', async () => {
		const originalFetch = globalThis.fetch;
		let requestUrl = '';
		let requestInit: RequestInit | undefined;
		const analyticsPayloads: Array<{ events: Array<{ name: string }> }> = [];
		const analytics = new AnalyticsClient(createAnalyticsStorage(), {
			version: '0.1.8',
			isEnabled: () => true,
			fetcher: async (_input, init) => {
				analyticsPayloads.push(JSON.parse(String(init?.body)) as { events: Array<{ name: string }> });
				return new Response(null, { status: 202 });
			}
		});
		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			requestUrl = String(input);
			requestInit = init;
			return new Response(JSON.stringify({
				result: 'Explanation',
				mermaid: 'graph TD\nA["Start"] --> B["Finish"]'
			}), { status: 200 });
		};

		try {
			const provider = new CodeLearnerViewProvider(vscode.Uri.file('.'), createTestSecrets(undefined), analytics);
			await provider.handleGenerateConceptualModel('print(1)', 'python');
			await new Promise<void>(resolve => setImmediate(resolve));
			await analytics.flush();

			assert.match(requestUrl, /vercel\.app\/api\/explain$/);
			assert.strictEqual(new Headers(requestInit?.headers).get('Authorization'), null);
			const body = JSON.parse(String(requestInit?.body)) as Record<string, unknown>;
			assert.deepStrictEqual(Object.keys(body).sort(), ['code', 'languageId', 'mode', 'snippet']);
			assert.strictEqual(body.mode, 'conceptual_model');
			const eventNames = analyticsPayloads.flatMap(payload => payload.events.map(event => event.name));
			assert.deepStrictEqual(eventNames.sort(), ['flowchart_generated', 'managed_api_used']);
			assert.doesNotMatch(JSON.stringify(analyticsPayloads), /print\(1\)/);
		} finally {
			analytics.dispose();
			globalThis.fetch = originalFetch;
		}
	});
});
