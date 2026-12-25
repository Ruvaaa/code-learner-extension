import * as vscode from 'vscode';
import { AnalyticsClient } from './analytics';
import { combineConceptualModelResponse, renderMermaidFlowchart } from './flowchart';
import { escapeHtml } from './html';
import { discoverProviderModels } from './modelDiscovery';
import { renderSafeMarkdown } from './safeMarkdown';

const BYOK_SECRET_KEY = 'codeLearner.byokApiKey';
const LEGACY_API_KEY_SETTING = 'codeLearner.apiKey';
const AI_REQUEST_TIMEOUT_MS = 60_000;
const CONCEPTUAL_MODEL_INSTRUCTIONS = 'Explain the actual end-to-end project flow for a beginner. Start at program start, show the user inputs, the important processing/calculations, decisions or loops where they affect the flow, and the final outputs/end. Use a small number of clear, concise steps; do not make a box for every line or function. Include an overview after the chart. The first part of your response must be one Mermaid flowchart in a ```mermaid fenced block using only `flowchart TD`, simple node IDs, square-bracket labels, arrows, and optional `-->|Yes|` or `-->|No|` branch labels. Keep node labels concise and base every step on the supplied code.';

interface AiRequestPayload {
    mode: string;
    snippet?: string;
    code?: string;
    fullContext?: string;
    languageId?: string;
    error?: string;
    instructions?: string;
}

interface ProxyResponse {
    result?: string;
    message?: string;
    text?: string;
    explanation?: string;
    mermaid?: string;
}

interface ProviderResponse {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string } | string;
    message?: string;
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS) });
}

function isAllowedProviderEndpoint(endpoint: string): boolean {
    try {
        const url = new URL(endpoint);
        if (url.username || url.password) {
            return false;
        }
        return url.protocol === 'https:'
            || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    } catch {
        return false;
    }
}

function getErrorMessage(error: unknown): string {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        return `The request timed out after ${AI_REQUEST_TIMEOUT_MS / 1000} seconds.`;
    }
    return error instanceof Error ? error.message : 'An unexpected error occurred.';
}

function getResponseError(body: string): string {
    try {
        const data = JSON.parse(body) as { error?: unknown; message?: unknown };
        if (typeof data.error === 'string') {
            return data.error;
        }
        if (data.error && typeof data.error === 'object' && 'message' in data.error && typeof data.error.message === 'string') {
            return data.error.message;
        }
        if (typeof data.message === 'string') {
            return data.message;
        }
    } catch {
        // Use the plain-text provider response below.
    }

    return body.trim().slice(0, 500) || 'The provider rejected the request.';
}

function parseResponseJson<T>(body: string): T | undefined {
    try {
        return JSON.parse(body) as T;
    } catch {
        return undefined;
    }
}

async function promptForProviderModel(
    endpoint: string,
    apiKey: string,
    apiKeyHeader: string,
    apiKeyPrefix: string
): Promise<string | undefined> {
    let models: string[] = [];
    try {
        models = await discoverProviderModels({
            endpoint,
            apiKey,
            header: apiKeyHeader,
            prefix: apiKeyPrefix
        });
        if (!models.length) {
            throw new Error('The provider did not return any model IDs.');
        }
    } catch (error) {
        await vscode.window.showWarningMessage(
            'Could not retrieve this provider’s model list. It may not support model discovery; enter a model ID manually.'
        );
        return vscode.window.showInputBox({
            title: 'Enter Model ID',
            prompt: 'Enter a model ID enabled for this API key.',
            placeHolder: 'Model ID from your provider',
            ignoreFocusOut: true,
            validateInput: value => value.trim() ? undefined : 'A model ID is required.'
        });
    }

    const manualOption = {
        label: 'Enter model ID manually',
        description: 'Use a model ID from your provider.',
        modelId: ''
    };
    const selection = await vscode.window.showQuickPick([
        ...models.map(modelId => ({ label: modelId, description: 'Available to this API key.', modelId })),
        manualOption
    ], {
        title: 'Choose an AI Model',
        placeHolder: 'Select a model available to your API key'
    });
    if (!selection) {
        return undefined;
    }
    if (!selection.modelId) {
        return vscode.window.showInputBox({
            title: 'Enter Model ID',
            prompt: 'Enter a model ID enabled for this API key.',
            placeHolder: 'Model ID from your provider',
            ignoreFocusOut: true,
            validateInput: value => value.trim() ? undefined : 'A model ID is required.'
        });
    }
    return selection.modelId;
}

async function migrateLegacyApiKey(secrets: vscode.SecretStorage): Promise<void> {
    const configuration = vscode.workspace.getConfiguration('codeLearner');
    const inspection = configuration.inspect<string>(LEGACY_API_KEY_SETTING);
    const legacyKey = configuration.get<string>(LEGACY_API_KEY_SETTING);
    if (!legacyKey) {
        return;
    }

    await secrets.store(BYOK_SECRET_KEY, legacyKey);
    for (const [value, target] of [
        [inspection?.globalValue, vscode.ConfigurationTarget.Global],
        [inspection?.workspaceValue, vscode.ConfigurationTarget.Workspace],
        [inspection?.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder]
    ] as const) {
        if (value) {
            await configuration.update(LEGACY_API_KEY_SETTING, undefined, target);
        }
    }
}

async function configureApiKey(secrets: vscode.SecretStorage, analytics: AnalyticsClient): Promise<void> {
    const configuration = vscode.workspace.getConfiguration('codeLearner');
    const providers = [
        { label: 'Groq', description: 'Use Groq’s API', id: 'groq' },
        { label: 'Hugging Face', description: 'Use Hugging Face Inference', id: 'huggingface' },
        { label: 'Custom OpenAI-compatible API', description: 'Use another compatible service', id: 'custom' }
    ] as const;
    const selectedProvider = await vscode.window.showQuickPick(providers, {
        title: 'Set Up Bring Your Own Key',
        placeHolder: 'Choose your AI provider'
    });
    if (!selectedProvider) {
        return;
    }

    let endpoint: string | undefined;
    let apiKeyHeader: string | undefined;
    let apiKeyPrefix: string | undefined;

    if (selectedProvider.id === 'custom') {
        endpoint = await vscode.window.showInputBox({
            title: 'Custom API Endpoint',
            prompt: 'Enter the full OpenAI-compatible chat-completions URL.',
            value: configuration.get<string>('endpoint', ''),
            placeHolder: 'https://api.example.com/v1/chat/completions',
            ignoreFocusOut: true,
            validateInput: value => {
                try {
                    const url = new URL(value.trim());
                    return isAllowedProviderEndpoint(url.toString())
                        ? undefined
                        : 'Use HTTPS, or HTTP only for a local endpoint (localhost or loopback).';
                } catch {
                    return 'Enter a valid HTTPS URL or a local HTTP endpoint.';
                }
            }
        });
        if (!endpoint) {
            return;
        }

        const authOptions = [
            { label: 'Bearer token', description: 'Authorization: Bearer <key>', header: 'Authorization', prefix: 'Bearer ' },
            { label: 'API key header', description: 'x-api-key: <key>', header: 'x-api-key', prefix: '' },
            { label: 'Custom header', description: 'Choose a header name and optional prefix', custom: true }
        ];
        const auth = await vscode.window.showQuickPick(authOptions, {
            title: 'Custom API Authentication',
            placeHolder: 'Choose how the API expects its key'
        });
        if (!auth) {
            return;
        }
        if ('custom' in auth && auth.custom) {
            apiKeyHeader = await vscode.window.showInputBox({
                title: 'API Key Header',
                prompt: 'Enter the HTTP header name used for the API key.',
                value: configuration.get<string>('apiKeyHeader', 'Authorization'),
                placeHolder: 'Authorization',
                ignoreFocusOut: true,
                validateInput: value => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value.trim())
                    ? undefined
                    : 'Enter a valid HTTP header name.'
            });
            if (!apiKeyHeader) {
                return;
            }
            apiKeyPrefix = await vscode.window.showInputBox({
                title: 'API Key Prefix',
                prompt: 'Optional text to put before the key (for example, "Bearer ").',
                value: configuration.get<string>('apiKeyPrefix', 'Bearer '),
                ignoreFocusOut: true
            });
            if (apiKeyPrefix === undefined) {
                return;
            }
        } else {
            apiKeyHeader = auth.header;
            apiKeyPrefix = auth.prefix;
        }
    }

    const apiKey = await vscode.window.showInputBox({
        title: `Configure ${selectedProvider.label} API Key`,
        prompt: 'Enter your API key. It is stored securely in VS Code Secret Storage.',
        password: true,
        ignoreFocusOut: true,
        validateInput: value => value.trim() ? undefined : 'An API key is required.'
    });

    if (!apiKey) {
        return;
    }

    const providerEndpoint = selectedProvider.id === 'custom'
        ? endpoint
        : selectedProvider.id === 'groq'
            ? 'https://api.groq.com/openai/v1/chat/completions'
            : 'https://router.huggingface.co/v1/chat/completions';
    if (!providerEndpoint) {
        await vscode.window.showErrorMessage('Code Learner could not determine the selected provider endpoint.');
        return;
    }
    const model = await promptForProviderModel(
        providerEndpoint,
        apiKey.trim(),
        apiKeyHeader ?? 'Authorization',
        apiKeyPrefix ?? 'Bearer '
    );
    if (!model) {
        return;
    }

    await configuration.update('provider', selectedProvider.id, vscode.ConfigurationTarget.Global);
    await configuration.update('model', model, vscode.ConfigurationTarget.Global);
    if (selectedProvider.id === 'custom') {
        await configuration.update('endpoint', endpoint, vscode.ConfigurationTarget.Global);
        await configuration.update('apiKeyHeader', apiKeyHeader, vscode.ConfigurationTarget.Global);
        await configuration.update('apiKeyPrefix', apiKeyPrefix, vscode.ConfigurationTarget.Global);
    }
    await secrets.store(BYOK_SECRET_KEY, apiKey.trim());
    void analytics.record('byok_configured');
    await vscode.window.showInformationMessage(`${selectedProvider.label} is ready to use.`);
}

export function activate(context: vscode.ExtensionContext) {
    const analytics = new AnalyticsClient(context.globalState, {
        version: String(context.extension.packageJSON.version),
        isEnabled: () => vscode.workspace.getConfiguration('codeLearner').get<boolean>('analytics.enabled', true)
    });
    const analyticsConfigListener = vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('codeLearner.analytics.enabled')) {
            analytics.onConfigurationChanged();
        }
    });
    context.subscriptions.push(analytics, analyticsConfigListener);

    const provider = new CodeLearnerViewProvider(context.extensionUri, context.secrets, analytics);
    void migrateLegacyApiKey(context.secrets).catch(error => {
        void vscode.window.showErrorMessage(`Code Learner could not migrate the saved API key: ${getErrorMessage(error)}`);
    });

    const configureApiKeyCommand = vscode.commands.registerCommand(
        'code-learner.configureApiKey',
        () => configureApiKey(context.secrets, analytics)
    );

    const clearApiKeyCommand = vscode.commands.registerCommand(
        'code-learner.clearApiKey',
        async () => {
            await context.secrets.delete(BYOK_SECRET_KEY);
            await vscode.window.showInformationMessage('Code Learner BYOK API key removed. The extension will use the serverless proxy.');
        }
    );

    // Register provider using the updated view ID matching package.json
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            CodeLearnerViewProvider.viewType,
            provider,
            {
                webviewOptions: {
                    retainContextWhenHidden: true
                }
            }
        )
    );

    // 1. Explain Selected Code
    const explainCodeCommand = vscode.commands.registerCommand(
        'code-learner.explainCode',
        async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('Open a code file to start learning!');
                return;
            }

            const selection = editor.selection;
            const selectedText = editor.document.getText(selection);

            if (!selectedText.trim()) {
                vscode.window.showInformationMessage('Please highlight some code first!');
                return;
            }

            const languageId = editor.document.languageId;
            await provider.handleExplainCode(selectedText, languageId, editor.document.getText());
        }
    );

    // 2. Generate File Conceptual Model
    const generateModelCommand = vscode.commands.registerCommand(
        'code-learner.generateConceptualModel',
        async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('Open a code file to generate a model!');
                return;
            }

            const fullText = editor.document.getText();
            if (!fullText.trim()) {
                vscode.window.showInformationMessage('The active file is empty.');
                return;
            }

            const languageId = editor.document.languageId;
            await provider.handleGenerateConceptualModel(fullText, languageId);
        }
    );

    // 3. Add Quick Inline Note
    const addQuickCommentCommand = vscode.commands.registerCommand(
        'code-learner.addQuickComment',
        async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                return;
            }

            const selection = editor.selection;
            const selectedText = editor.document.getText(selection);

            if (!selectedText.trim()) {
                vscode.window.showInformationMessage('Highlight code to generate an explanatory note.');
                return;
            }

            const comment = await provider.generateQuickComment(selectedText, editor.document.languageId);
            if (comment) {
                await editor.edit((editBuilder: vscode.TextEditorEdit) => {
                    editBuilder.insert(selection.start, `${comment}\n`);
                });
            }
        }
    );

    // 4. Show Examples & Mini-Projects
    const getExamplesCommand = vscode.commands.registerCommand(
        'code-learner.getExamplesAndProjects',
        async () => {
            const editor = vscode.window.activeTextEditor;
            const languageId = editor ? editor.document.languageId : 'python';
            const codeContext = editor ? editor.document.getText(editor.selection) : '';

            await provider.handleGetExamplesAndProjects(languageId, codeContext);
        }
    );

    // 5. Explain Error (Diagnostic Command)
    const explainErrorCommand = vscode.commands.registerCommand(
        'code-learner.explainError',
        async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('Open a code file to analyze errors!');
                return;
            }

            const document = editor.document;
            const position = editor.selection.active;
            const diagnostics = vscode.languages.getDiagnostics(document.uri);

            // Filter for errors at current cursor position or active selection
            let activeErrors = diagnostics.filter(d => 
                d.severity === vscode.DiagnosticSeverity.Error && 
                d.range.contains(position)
            );

            // Fallback: If no error is directly under cursor, pick the first error in the file
            if (activeErrors.length === 0) {
                activeErrors = diagnostics.filter(d => d.severity === vscode.DiagnosticSeverity.Error);
            }

            if (activeErrors.length === 0) {
                vscode.window.showInformationMessage('No active errors detected in this file.');
                return;
            }

            const targetDiagnostic = activeErrors[0];
            const errorMessage = targetDiagnostic.message;
            const errorLine = targetDiagnostic.range.start.line;

            // Extract surrounding context (10 lines above & below the error)
            const startLine = Math.max(0, errorLine - 10);
            const endLine = Math.min(document.lineCount - 1, errorLine + 10);
            const codeContext = document.getText(
                new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length)
            );

            await provider.handleExplainError(errorMessage, codeContext, document.languageId);
        }
    );

    // Notebook Execution Failure Listener
    const notebooksApi = (vscode as Record<string, any>).notebooks;
    if (notebooksApi && typeof notebooksApi.onDidChangeNotebookCellExecutionState === 'function') {
        context.subscriptions.push(notebooksApi.onDidChangeNotebookCellExecutionState(async (event: any) => {
            if (event.state === 1 || event.state === 'Idle') {
                const cell = event.cell;
                if (!cell || !Array.isArray(cell.outputs)) {
                    return;
                }

                const errorOutput = cell.outputs.find((o: any) =>
                    o.items && Array.isArray(o.items) && o.items.some((item: any) => item.mime === 'application/vnd.code.notebook.error')
                );

                if (errorOutput) {
                    const errorItem = errorOutput.items.find(
                        (item: any) => item.mime === 'application/vnd.code.notebook.error'
                    );

                    if (errorItem) {
                        const errorText = new TextDecoder().decode(errorItem.data);
                        const cellCode = cell.document ? cell.document.getText() : '';
                        await provider.handleNotebookError(cellCode, errorText);
                    }
                }
            }
        }));
    }

    context.subscriptions.push(
        configureApiKeyCommand,
        clearApiKeyCommand,
        explainCodeCommand,
        generateModelCommand,
        addQuickCommentCommand,
        getExamplesCommand,
        explainErrorCommand
    );

    void analytics.record('extension_activated');
}

export class CodeLearnerViewProvider implements vscode.WebviewViewProvider {
    // UPDATED: Points to the updated view ID in package.json to guarantee dedicated Activity Bar placement
    public static readonly viewType = 'codeLearner.mainSidebarView';
    private _view?: vscode.WebviewView;

    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _secrets: vscode.SecretStorage,
        private readonly _analytics?: AnalyticsClient
    ) {}

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ) {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: false,
            localResourceRoots: [this._extensionUri]
        };

        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview, '<p>Highlight code and right-click to start learning!</p>');
    }

    public async handleExplainCode(code: string, languageId: string, fullContext: string) {
        void this._analytics?.record('explanation_requested');
        void this._analytics?.record('code_explanation_requested');
        this.showLoading('Explaining code in plain English...', code);
        const response = await this.queryAiProxy({
            mode: 'explain',
            snippet: code,
            code,
            fullContext,
            languageId
        });
        await this.renderMarkdownResponse(response, code);
    }

    public async handleGenerateConceptualModel(code: string, languageId: string) {
        this.showLoading('Generating visual conceptual model...');
        const response = await this.queryAiProxy({
            mode: 'conceptual_model',
            instructions: CONCEPTUAL_MODEL_INSTRUCTIONS,
            snippet: code,
            code,
            languageId
        });
        await this.renderMarkdownResponse(response, undefined, true);
    }

    public async generateQuickComment(code: string, languageId: string): Promise<string | null> {
        this.showLoading('Generating inline comment...', code);
        const response = await this.queryAiProxy({
            mode: 'quick_comment',
            snippet: code,
            code,
            languageId
        });

        const cleanNote = response
            .split('\n')
            .map(line => line.replace(/^#+\s*/, '').replace(/^\*\s*/, '').trim())
            .filter(Boolean)
            .join(' | ');

        return cleanNote ? `# Note: ${cleanNote}` : null;
    }

    public async handleGetExamplesAndProjects(languageId: string, codeContext: string) {
        this.showLoading('Finding related examples & mini-projects...', codeContext);
        const response = await this.queryAiProxy({
            mode: 'examples_and_projects',
            snippet: codeContext,
            code: codeContext,
            languageId
        });
        await this.renderMarkdownResponse(response, codeContext);
    }

    public async handleExplainError(errorMessage: string, codeContext: string, languageId: string) {
        void this._analytics?.record('explanation_requested');
        this.showLoading('Analyzing error diagnostics...', codeContext);
        const response = await this.queryAiProxy({
            mode: 'explain_error',
            error: errorMessage,
            snippet: codeContext,
            code: codeContext,
            languageId
        });
        await this.renderMarkdownResponse(response, codeContext);
    }

    public async handleNotebookError(code: string, errorText: string) {
        void this._analytics?.record('explanation_requested');
        this.showLoading('Analyzing notebook execution error...', code);
        const response = await this.queryAiProxy({
            mode: 'notebook_error',
            snippet: code,
            code,
            error: errorText,
            languageId: 'python'
        });
        await this.renderMarkdownResponse(response, code);
    }

    private async queryAiProxy(payload: AiRequestPayload): Promise<string> {
        try {
            const apiKey = await this._secrets.get(BYOK_SECRET_KEY);
            if (apiKey) {
                return await this.queryByokProvider(payload, apiKey);
            }

            const proxyPayload = { ...payload };
            delete proxyPayload.instructions;
            const response = await fetchWithTimeout('https://code-learnler-extension-proxy.vercel.app/api/explain', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(proxyPayload)
            });
            const body = await response.text();

            if (!response.ok) {
                return `**Proxy Error ${response.status}:** ${getResponseError(body)}`;
            }

            const data = parseResponseJson<ProxyResponse>(body);
            if (!data) {
                return '**Proxy Response Error:** The server returned invalid JSON.';
            }

            const result = [data.result, data.explanation, data.message, data.text]
                .find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
            if (result) {
                void this._analytics?.record('managed_api_used');
            }
            return payload.mode === 'conceptual_model'
                ? combineConceptualModelResponse(result || 'No response generated.', typeof data.mermaid === 'string' ? data.mermaid : undefined)
                : result || 'No response generated.';
        } catch (error) {
            return `**Request Error:** ${getErrorMessage(error)}`;
        }
    }

    private async queryByokProvider(
        payload: AiRequestPayload,
        apiKey: string,
        modelOverride?: string,
        mayRediscoverModel = true
    ): Promise<string> {
        const configuration = vscode.workspace.getConfiguration('codeLearner');
        const provider = configuration.get<string>('provider', 'groq');
        let model = modelOverride ?? configuration.get<string>('model', '').trim();
        const endpoint = provider === 'huggingface'
            ? 'https://router.huggingface.co/v1/chat/completions'
            : provider === 'groq'
                ? 'https://api.groq.com/openai/v1/chat/completions'
                : configuration.get<string>('endpoint', '').trim();
        const apiKeyHeader = provider === 'custom'
            ? configuration.get<string>('apiKeyHeader', 'Authorization').trim()
            : 'Authorization';
        const apiKeyPrefix = provider === 'custom'
            ? configuration.get<string>('apiKeyPrefix', 'Bearer ')
            : 'Bearer ';

        if (!endpoint) {
            return '**BYOK Configuration Error:** Set `Code Learner: Endpoint` to the custom provider’s chat-completions URL.';
        }
        if (!model) {
            return '**BYOK Configuration Error:** Set `Code Learner: Model` to a model ID supported by the custom provider.';
        }
        if (!isAllowedProviderEndpoint(endpoint)) {
            return '**BYOK Configuration Error:** `Code Learner: Endpoint` must use HTTPS, or HTTP only for a local endpoint (localhost or loopback).';
        }
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(apiKeyHeader)) {
            return '**BYOK Configuration Error:** `Code Learner: API Key Header` must be a valid HTTP header name.';
        }
        if (!model) {
            const selectedModel = await promptForProviderModel(endpoint, apiKey, apiKeyHeader, apiKeyPrefix);
            if (!selectedModel) {
                return '**Model selection cancelled.** No AI request was sent. You can try again when you’re ready.';
            }
            model = selectedModel;
            await configuration.update('model', model, vscode.ConfigurationTarget.Global);
        }

        const modeInstructions: Record<string, string> = {
            explain: 'Explain the selected code clearly for an absolute beginner. Define unfamiliar terms.',
            conceptual_model: CONCEPTUAL_MODEL_INSTRUCTIONS,
            quick_comment: 'Generate one concise explanatory comment for the selected code. Reply with only the comment text.',
            examples_and_projects: 'Suggest practical examples and beginner-friendly mini-project ideas related to the code.',
            explain_error: 'Explain the programming error in plain language and suggest a beginner-friendly fix.',
            notebook_error: 'Explain the notebook execution error and suggest a beginner-friendly fix.'
        };
        const instruction = String(payload.instructions || modeInstructions[String(payload.mode)] || 'Help the beginner understand this code.');
        const userContent = [
            instruction,
            `Language: ${payload.languageId || 'unknown'}`,
            payload.error ? `Error: ${payload.error}` : '',
            payload.fullContext ? `Full file context:\n${payload.fullContext}` : '',
            payload.code ? `Code:\n${payload.code}` : ''
        ].filter(Boolean).join('\n\n');

        try {
            const response = await fetchWithTimeout(endpoint, {
                method: 'POST',
                headers: {
                    [apiKeyHeader]: `${apiKeyPrefix}${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    model,
                    messages: [
                        {
                            role: 'system',
                            content: 'You are Code Learner, a patient programming tutor. Use plain English and be accurate.'
                        },
                        {
                            role: 'user',
                            content: userContent
                        }
                    ],
                    temperature: 0.7
                })
            });
            const body = await response.text();

            if (!response.ok) {
                if (response.status === 404) {
                    if (mayRediscoverModel) {
                        const selectedModel = await promptForProviderModel(endpoint, apiKey, apiKeyHeader, apiKeyPrefix);
                        if (!selectedModel) {
                            return '**Model selection cancelled.** The provider request was not retried.';
                        }
                        if (selectedModel !== model) {
                            await configuration.update('model', selectedModel, vscode.ConfigurationTarget.Global);
                            return this.queryByokProvider(payload, apiKey, selectedModel, false);
                        }
                    }
                    return `**BYOK Model or Endpoint Not Found:** The provider could not use \`${model}\`. Choose another available model or check the endpoint.`;
                }
                return `**BYOK Error ${response.status}:** ${getResponseError(body)}`;
            }

            const data = parseResponseJson<ProviderResponse>(body);
            if (!data) {
                return '**BYOK Response Error:** The provider returned invalid JSON.';
            }
            const content = data.choices?.[0]?.message?.content;
            const result = content?.trim();
            if (result) {
                void this._analytics?.record('byok_api_used');
            }
            return result || 'No response generated.';
        } catch (error) {
            return `**BYOK Request Error:** ${getErrorMessage(error)}`;
        }
    }

    private showLoading(message: string, snippetCode?: string) {
        if (this._view) {
            this._view.show?.(true);
            const loadingHtml = `<div class="loading"><div class="spinner"></div><p>${message}</p></div>`;
            this._view.webview.html = this._getHtmlForWebview(this._view.webview, loadingHtml, snippetCode);
        }
    }

    private async renderMarkdownResponse(markdownText: string, snippetCode?: string, isConceptualModel = false) {
        const flowchartHtml = isConceptualModel ? renderMermaidFlowchart(markdownText) : undefined;
        if (flowchartHtml) {
            void this._analytics?.record('flowchart_generated');
        }
        if (this._view) {
            try {
                const narrative = isConceptualModel
                    ? markdownText.replace(/```mermaid\s*[\s\S]*?```/i, '').trim()
                    : markdownText;
                const htmlContent = await renderSafeMarkdown(narrative);
                const missingChartMessage = isConceptualModel && !flowchartHtml
                    ? '<p class="flowchart-warning">The response did not include a valid flowchart. Try generating the conceptual model again.</p>'
                    : '';
                this._view.webview.html = this._getHtmlForWebview(
                    this._view.webview,
                    `${flowchartHtml ?? ''}${missingChartMessage}${htmlContent}`,
                    snippetCode
                );
            } catch (error) {
                const message = `<p class="flowchart-warning">Could not format the response: ${escapeHtml(getErrorMessage(error))}</p><pre>${escapeHtml(markdownText)}</pre>`;
                this._view.webview.html = this._getHtmlForWebview(this._view.webview, message, snippetCode);
            }
        }
    }

    private _getHtmlForWebview(webview: vscode.Webview, bodyContent: string, snippetCode?: string) {
        const snippetBlock = snippetCode && snippetCode.trim() ? `
            <div class="card snippet-card">
                <div class="card-label">SELECTED SNIPPET:</div>
                <pre><code>${escapeHtml(snippetCode.trim())}</code></pre>
            </div>
        ` : '';

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
    <style>
        body {
            font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
            font-size: var(--vscode-font-size, 13px);
            padding: 14px;
            background-color: var(--vscode-sideBar-background);
            color: var(--vscode-foreground);
            line-height: 1.6;
            overflow-wrap: anywhere;
        }

        .header {
            display: flex;
            align-items: center;
            gap: 10px;
            margin-bottom: 16px;
        }

        .header-badge {
            background-color: var(--vscode-badge-background);
            color: var(--vscode-badge-foreground);
            font-weight: bold;
            font-size: 13px;
            padding: 4px 8px;
            border-radius: 6px;
            display: flex;
            align-items: center;
            justify-content: center;
        }

        .header-title {
            font-size: 16px;
            font-weight: 700;
            color: var(--vscode-sideBarTitle-foreground, var(--vscode-foreground));
            margin: 0;
        }

        .section-label {
            font-size: 10px;
            font-weight: 800;
            letter-spacing: 1px;
            color: var(--vscode-textLink-foreground);
            text-transform: uppercase;
            margin-bottom: 8px;
        }

        .card {
            background-color: var(--vscode-editor-background);
            border: 1px solid var(--vscode-widget-border, var(--vscode-activityBar-border, transparent));
            border-radius: 10px;
            padding: 14px;
            margin-bottom: 14px;
            min-width: 0;
            max-width: 100%;
        }

        .markdown-table-wrap {
            max-width: 100%;
            overflow-x: auto;
        }

        .markdown-table-wrap table {
            width: 100%;
            table-layout: fixed;
            border-collapse: collapse;
        }

        .markdown-table-wrap th,
        .markdown-table-wrap td {
            border: 1px solid var(--vscode-widget-border, var(--vscode-activityBar-border, transparent));
            padding: 6px 8px;
            text-align: left;
            vertical-align: top;
            overflow-wrap: anywhere;
        }

        .snippet-card {
            background-color: var(--vscode-editor-background);
            border-radius: 10px;
        }

        .card-label {
            font-size: 10px;
            font-weight: 700;
            color: var(--vscode-textPreformat-foreground, var(--vscode-textLink-foreground));
            letter-spacing: 0.8px;
            margin-bottom: 6px;
        }

        pre, code {
            font-family: var(--vscode-editor-font-family, "Fira Code", monospace);
            background: var(--vscode-textCodeBlock-background, var(--vscode-editor-background));
            border-radius: 6px;
            padding: 3px 6px;
            color: var(--vscode-textPreformat-foreground, var(--vscode-editor-foreground));
        }

        pre {
            padding: 10px;
            overflow-x: auto;
            border: 1px solid var(--vscode-widget-border, transparent);
            margin: 4px 0;
        }

        pre code {
            padding: 0;
            background: transparent;
        }

        h1, h2, h3, h4 {
            color: var(--vscode-textLink-foreground);
            margin-top: 16px;
            margin-bottom: 8px;
            font-weight: 700;
        }

        h1 { font-size: 18px; color: var(--vscode-foreground); }
        h2 { font-size: 15px; }
        h3 { font-size: 13px; }

        ul {
            padding-left: 18px;
            margin: 8px 0;
        }

        li {
            margin-bottom: 8px;
        }

        li strong, p strong {
            color: var(--vscode-foreground);
        }

        .loading {
            display: flex;
            flex-direction: column;
            align-items: center;
            margin-top: 30px;
            color: var(--vscode-descriptionForeground);
        }

        .flowchart-card {
            background: var(--vscode-editor-background);
            border: 1px solid var(--vscode-widget-border, var(--vscode-activityBar-border, transparent));
            border-radius: 10px;
            padding: 14px 8px;
            margin-bottom: 14px;
            overflow: hidden;
        }

        .flowchart-title {
            color: var(--vscode-textLink-foreground);
            font-size: 10px;
            font-weight: 800;
            letter-spacing: 1px;
            margin: 0 6px 12px;
        }

        .flowchart-svg {
            display: block;
            height: auto;
            max-height: 65vh;
            width: 100%;
        }

        .flow-node {
            fill: var(--vscode-button-background, #2563eb);
            stroke: var(--vscode-focusBorder, #60a5fa);
            stroke-width: 1.5;
        }

        .node-label {
            fill: var(--vscode-button-foreground, #fff);
            font-size: 13px;
            font-family: var(--vscode-font-family, sans-serif);
        }

        .flow-edge {
            fill: none;
            stroke: var(--vscode-textLink-foreground, #60a5fa);
            stroke-width: 2;
        }

        .arrow-head {
            fill: var(--vscode-textLink-foreground, #60a5fa);
        }

        .edge-label {
            fill: var(--vscode-descriptionForeground);
            font-size: 11px;
            font-family: var(--vscode-font-family, sans-serif);
        }

        .flowchart-warning {
            border-left: 3px solid var(--vscode-editorWarning-foreground);
            color: var(--vscode-descriptionForeground);
            padding: 8px 10px;
        }

        .spinner {
            border: 3px solid var(--vscode-activityBar-inactiveForeground, rgba(255,255,255,0.2));
            border-top: 3px solid var(--vscode-progressBar-background, var(--vscode-textLink-foreground));
            border-radius: 50%;
            width: 26px;
            height: 26px;
            animation: spin 0.8s linear infinite;
            margin-bottom: 12px;
        }

        @keyframes spin {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }
    </style>
</head>
<body>
    <div class="section-label">CODE EXPLANATION</div>
    <div class="header">
        <div class="header-badge">&lt;/&gt;</div>
        <div class="header-title">Code Learner</div>
    </div>

    ${snippetBlock}

    <div class="card">
        ${bodyContent}
    </div>
</body>
</html>`;
    }
}

export function deactivate() {}