interface ModelListOptions {
    endpoint: string;
    apiKey: string;
    header: string;
    prefix: string;
    fetcher?: typeof fetch;
}

const MAX_MODEL_RESPONSE_LENGTH = 256 * 1024;
const MAX_MODELS = 200;
const MAX_MODEL_ID_LENGTH = 200;

export function getModelsEndpoint(chatCompletionsEndpoint: string): string | undefined {
    try {
        const url = new URL(chatCompletionsEndpoint);
        const modelsPath = url.pathname.replace(/\/chat\/completions\/?$/, '/models');
        if (modelsPath === url.pathname) {
            return undefined;
        }
        url.pathname = modelsPath;
        url.hash = '';
        return url.toString();
    } catch {
        return undefined;
    }
}

export function parseModelIds(payload: unknown): string[] {
    if (!payload || typeof payload !== 'object') {
        return [];
    }
    const record = payload as { data?: unknown; models?: unknown };
    const entries = Array.isArray(payload)
        ? payload
        : Array.isArray(record.data)
            ? record.data
            : Array.isArray(record.models) ? record.models : [];
    const ids = new Set<string>();
    for (const entry of entries) {
        const id = typeof entry === 'string'
            ? entry
            : entry && typeof entry === 'object' && 'id' in entry && typeof entry.id === 'string'
                ? entry.id
                : entry && typeof entry === 'object' && 'name' in entry && typeof entry.name === 'string'
                    ? entry.name
                    : '';
        const normalized = id.trim();
        if (normalized && normalized.length <= MAX_MODEL_ID_LENGTH) {
            ids.add(normalized);
        }
        if (ids.size >= MAX_MODELS) {
            break;
        }
    }
    return [...ids];
}

export async function discoverProviderModels(options: ModelListOptions): Promise<string[]> {
    const endpoint = getModelsEndpoint(options.endpoint);
    if (!endpoint) {
        throw new Error('The endpoint does not expose a compatible models URL.');
    }
    const response = await (options.fetcher ?? fetch)(endpoint, {
        method: 'GET',
        headers: {
            [options.header]: `${options.prefix}${options.apiKey}`,
            Accept: 'application/json'
        },
        signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) {
        throw new Error(`The models endpoint returned HTTP ${response.status}.`);
    }
    const body = await response.text();
    if (body.length > MAX_MODEL_RESPONSE_LENGTH) {
        throw new Error('The models response exceeded the size limit.');
    }
    let payload: unknown;
    try {
        payload = JSON.parse(body);
    } catch {
        throw new Error('The models endpoint returned invalid JSON.');
    }
    return parseModelIds(payload);
}
