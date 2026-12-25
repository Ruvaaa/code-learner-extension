import type * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';

export const ANALYTICS_EVENTS = [
    'extension_activated',
    'explanation_requested',
    'code_explanation_requested',
    'flowchart_generated',
    'byok_configured',
    'managed_api_used',
    'byok_api_used'
] as const;

export type AnalyticsEventName = typeof ANALYTICS_EVENTS[number];

interface AnalyticsEvent {
    name: AnalyticsEventName;
    timestamp: string;
}

interface AnalyticsStorage {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

interface AnalyticsOptions {
    version: string;
    isEnabled: () => boolean;
    endpoint?: string;
    fetcher?: typeof fetch;
}

const INSTALLATION_ID_KEY = 'codeLearner.analytics.installationId';
const DEFAULT_ANALYTICS_ENDPOINT = 'https://code-learnler-extension-proxy.vercel.app/api/analytics';
const FLUSH_DELAY_MS = 10_000;
const RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_QUEUE_SIZE = 100;
const MAX_BATCH_SIZE = 20;
const INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class AnalyticsClient implements vscode.Disposable {
    private readonly _queue: AnalyticsEvent[] = [];
    private readonly _fetcher: typeof fetch;
    private readonly _endpoint: string;
    private _installationId?: string;
    private _installationIdPromise?: Promise<string>;
    private _timer?: ReturnType<typeof setTimeout>;
    private _controller?: AbortController;
    private _sending?: Promise<void>;
    private _idCleanup?: Promise<void>;
    private _retryDelayMs = RETRY_DELAY_MS;
    private _generation = 0;
    private _disposed = false;

    constructor(
        private readonly _storage: AnalyticsStorage,
        private readonly _options: AnalyticsOptions
    ) {
        this._endpoint = _options.endpoint ?? DEFAULT_ANALYTICS_ENDPOINT;
        this._fetcher = _options.fetcher ?? fetch;
        const storedId = _storage.get<string>(INSTALLATION_ID_KEY);
        this._installationId = storedId && INSTALLATION_ID_PATTERN.test(storedId) ? storedId : undefined;
    }

    public async record(name: AnalyticsEventName): Promise<void> {
        if (this._disposed || !this.isEnabled() || !ANALYTICS_EVENTS.includes(name)) {
            return;
        }

        const event: AnalyticsEvent = { name, timestamp: new Date().toISOString() };
        const generation = this._generation;
        try {
            await this.getInstallationId();
            if (this._disposed || generation !== this._generation || !this.isEnabled()) {
                return;
            }
            this._queue.push(event);
            if (this._queue.length > MAX_QUEUE_SIZE) {
                this._queue.splice(0, this._queue.length - MAX_QUEUE_SIZE);
            }
            if (this._queue.length >= MAX_BATCH_SIZE) {
                void this.flush();
            } else {
                this.scheduleFlush(FLUSH_DELAY_MS);
            }
        } catch {
            // Analytics storage failures must not affect extension features.
        }
    }

    public async flush(): Promise<void> {
        if (this._sending) {
            return this._sending;
        }
        if (this._disposed) {
            this.discardPending();
            return;
        }
        if (!this.isEnabled()) {
            await this.onConfigurationChanged();
            return;
        }
        if (!this._queue.length) {
            return;
        }

        this.clearTimer();
        const generation = this._generation;
        const batch = this._queue.slice(0, MAX_BATCH_SIZE);
        const sending = this.sendBatch(batch, generation);
        this._sending = sending;
        try {
            await sending;
        } finally {
            if (this._sending === sending) {
                this._sending = undefined;
            }
            if (!this._disposed && this._queue.length && this.isEnabled()) {
                this.scheduleFlush(this._retryDelayMs);
            }
        }
    }

    public onConfigurationChanged(): Promise<void> {
        if (!this.isEnabled()) {
            this.discardPending();
            this._installationId = undefined;
            const pendingId = this._installationIdPromise;
            this._installationIdPromise = undefined;
            this._idCleanup = Promise.all([
                this._idCleanup?.catch(() => {}),
                pendingId?.catch(() => {})
            ]).then(async () => {
                await this._storage.update(INSTALLATION_ID_KEY, undefined);
                this._installationId = undefined;
            }).catch(() => {});
            return this._idCleanup;
        }
        return Promise.resolve();
    }

    public dispose(): void {
        this._disposed = true;
        this._generation++;
        this._queue.length = 0;
        this.clearTimer();
        this._controller?.abort();
    }

    private async sendBatch(batch: AnalyticsEvent[], generation: number): Promise<void> {
        let installationId: string;
        try {
            installationId = await this.getInstallationId();
        } catch {
            return;
        }
        if (this._disposed || generation !== this._generation || !this.isEnabled()) {
            return;
        }

        const controller = new AbortController();
        this._controller = controller;
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const response = await this._fetcher(this._endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    installationId,
                    extensionVersion: this._options.version,
                    events: batch
                }),
                signal: controller.signal
            });
            if (this._disposed || generation !== this._generation || !this.isEnabled()) {
                return;
            }
            if (response.ok) {
                this._queue.splice(0, batch.length);
                this._retryDelayMs = RETRY_DELAY_MS;
            } else if (response.status === 429) {
                const retryAfter = Number(response.headers.get('Retry-After'));
                this._retryDelayMs = Number.isFinite(retryAfter) && retryAfter > 0
                    ? Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS)
                    : RETRY_DELAY_MS;
            } else if (response.status >= 400 && response.status < 500) {
                this._queue.splice(0, batch.length);
            } else {
                this.increaseRetryDelay();
            }
        } catch {
            // Keep the bounded in-memory batch for a later retry; never log request data.
            this.increaseRetryDelay();
        } finally {
            clearTimeout(timeout);
            if (this._controller === controller) {
                this._controller = undefined;
            }
        }
    }

    private async getInstallationId(): Promise<string> {
        await this._idCleanup;
        if (this._installationId) {
            return this._installationId;
        }
        if (!this._installationIdPromise) {
            this._installationIdPromise = (async () => {
                const existing = this._storage.get<string>(INSTALLATION_ID_KEY);
                if (existing && INSTALLATION_ID_PATTERN.test(existing)) {
                    this._installationId = existing;
                    return existing;
                }
                const created = randomUUID();
                await this._storage.update(INSTALLATION_ID_KEY, created);
                this._installationId = created;
                return created;
            })();
        }
        try {
            return await this._installationIdPromise;
        } catch (error) {
            this._installationIdPromise = undefined;
            throw error;
        }
    }

    private isEnabled(): boolean {
        try {
            return this._options.isEnabled();
        } catch {
            return false;
        }
    }

    private discardPending(): void {
        this._generation++;
        this._queue.length = 0;
        this.clearTimer();
        this._controller?.abort();
    }

    private scheduleFlush(delay: number): void {
        if (this._timer || this._disposed || !this._queue.length || !this.isEnabled()) {
            return;
        }
        this._timer = setTimeout(() => {
            this._timer = undefined;
            void this.flush();
        }, delay);
    }

    private increaseRetryDelay(): void {
        this._retryDelayMs = Math.min(this._retryDelayMs * 2, MAX_RETRY_DELAY_MS);
    }

    private clearTimer(): void {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = undefined;
        }
    }
}
