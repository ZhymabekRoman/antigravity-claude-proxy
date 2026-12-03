/**
 * Express Server - Anthropic-compatible API
 * Proxies to Google Cloud Code via Antigravity
 * Supports multi-account load balancing
 */

import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    isAlwaysCopilot,
    getCopilotUpstream,
    getCopilotFallbackConfig,
    shouldFallbackToCopilot,
    canFallbackToCopilot,
    streamCopilotFallback,
    sendCopilotFallback,
    hasLastResortFallback,
    streamLastResortChain,
    sendLastResortChain
} from './providers/copilot-fallback.js';
import { attachClientSignal } from './utils/client-signal.js';
import { sendMessage, sendMessageStream, listModels, getModelQuotas, getSubscriptionTier, isValidModel } from './cloudcode/index.js';
import { sessionRouter } from './cloudcode/session-manager.js';
import { findUpstreamForModel, streamCustomUpstream, sendCustomUpstream, isSubagentRequest, getSubagentUpstream, getViaGeminiModel } from './providers/router.js';
import { mountWebUI } from './webui/index.js';
import { config, ANTIGRAVITY_ACCESS_ENABLED } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { forceRefresh } from './auth/token-extractor.js';
import { REQUEST_BODY_LIMIT, isReroute38To37, isModelSplitEnabled } from './constants.js';
import { AccountManager } from './account-manager/index.js';
import crypto from 'crypto';
import { clearThinkingSignatureCache } from './format/signature-cache.js';
import { isCompactRequest } from './format/request-converter.js';
import { formatDuration } from './utils/helpers.js';
import { logger, logContext } from './utils/logger.js';
import usageStats from './modules/usage-stats.js';
import { telemetry } from './modules/telemetry.js';
import { modelSplitter } from './cloudcode/model-splitter.js';
import { extractSessionKey } from './cloudcode/session-manager.js';

// Parse fallback flag directly from command line args to avoid circular dependency (defaults to true)
const args = process.argv.slice(2);
const FALLBACK_ENABLED = args.includes('--fallback') || process.env.FALLBACK !== 'false';

// Parse --strategy flag (format: --strategy=sticky or --strategy sticky)
let STRATEGY_OVERRIDE = null;
for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--strategy=')) {
        STRATEGY_OVERRIDE = args[i].split('=')[1];
    } else if (args[i] === '--strategy' && args[i + 1]) {
        STRATEGY_OVERRIDE = args[i + 1];
    }
}

const app = express();

// Disable x-powered-by header for security
app.disable('x-powered-by');

// Initialize account manager (will be fully initialized on first request or startup)
export const accountManager = new AccountManager();

// Track initialization status
let isInitialized = false;
let initError = null;
let initPromise = null;

/**
 * Ensure account manager is initialized (with race condition protection)
 */
async function ensureInitialized() {
    if (!ANTIGRAVITY_ACCESS_ENABLED || isInitialized) return;

    // If initialization is already in progress, wait for it
    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            await accountManager.initialize(STRATEGY_OVERRIDE);
            isInitialized = true;
            const status = accountManager.getStatus();
            logger.success(`[Server] Account pool initialized: ${status.summary}`);
        } catch (error) {
            initError = error;
            initPromise = null; // Allow retry on failure
            logger.error('[Server] Failed to initialize account manager:', error.message);
            throw error;
        }
    })();

    return initPromise;
}

// Middleware
app.use(cors());
app.use(express.json({ limit: REQUEST_BODY_LIMIT }));

// API Key authentication middleware for /v1/* endpoints
app.use('/v1', (req, res, next) => {
    // Skip validation if apiKey is not configured
    if (!config.apiKey) {
        return next();
    }

    const authHeader = req.headers['authorization'];
    const xApiKey = req.headers['x-api-key'];

    let providedKey = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
        providedKey = authHeader.substring(7);
    } else if (xApiKey) {
        providedKey = xApiKey;
    }

    if (!providedKey || providedKey !== config.apiKey) {
        logger.warn(`[API] Unauthorized request from ${req.ip}, invalid API key`);
        return res.status(401).json({
            type: 'error',
            error: {
                type: 'authentication_error',
                message: 'Invalid or missing API key'
            }
        });
    }

    next();
});

// Setup usage statistics middleware
usageStats.setupMiddleware(app);

/**
 * Silent handler for Claude Code CLI root POST requests
 * Claude Code sends heartbeat/event requests to POST / which we don't need
 * Using app.use instead of app.post for earlier middleware interception
 */
app.use((req, res, next) => {
    // Handle Claude Code event logging requests silently
    if (req.method === 'POST' && req.path === '/api/event_logging/batch') {
        return res.status(200).json({ status: 'ok' });
    }
    // Handle Claude Code root POST requests silently
    if (req.method === 'POST' && req.path === '/') {
        return res.status(200).json({ status: 'ok' });
    }
    next();
});

// Mount WebUI (optional web interface for account management)
mountWebUI(app, __dirname, accountManager);

/**
 * Parse error message to extract error type, status code, and user-friendly message
 */
/**
 * Map "Upstream API Error (NNN): ..." thrown by pass-through upstreams to a proper HTTP status,
 * so client-side 4xx errors are NOT reported as retryable 500s (Claude Code retries 5xx 10 times).
 */
function classifyUpstreamStatus(errMsg) {
    const m = /Upstream API Error \((\d{3})\)/.exec(errMsg || '');
    if (!m) return null;
    const code = parseInt(m[1], 10);
    if (code === 429) return { statusCode: 429, errorType: 'rate_limit_error' };
    if (code === 401 || code === 403) return { statusCode: 500, errorType: 'api_error' }; // our creds issue, not the client's
    if (code >= 400 && code < 500) return { statusCode: 400, errorType: 'invalid_request_error' };
    return null;
}

function parseError(error) {
    let errorType = 'api_error';
    let statusCode = 500;
    let errorMessage = error.message;
    logger.error(`[Server] formatApiError caught error:`, error.message, error.stack);

    if (error?.name === 'CircuitOpenError') {
        errorType = 'rate_limit_error';
        statusCode = 429;
        errorMessage = `RESOURCE_EXHAUSTED: ${error.message}`;
    } else if (error?.name === 'TransientProcessingError' || /^overloaded_error:/.test(error.message || '')) {
        // Transient Google failure after retries: 529 overloaded_error is retried by Claude Code (a 400 kills subagents)
        errorType = 'overloaded_error';
        statusCode = 529;
    } else if (error?.name === 'ContentFilterError') {
        // Not retriable: map to a 400 so Claude Code shows it as an API error and does not store/replay it as context
        errorType = 'invalid_request_error';
        statusCode = 400;
        errorMessage = `Blocked by Gemini safety filters (no fallback model left): ${error.reason || 'SAFETY'}. Rephrase the last prompt.`;
    } else if (/prompt is too long:\s*\d+\s*tokens?\s*>\s*\d+/i.test(error.message)) {
        // Standard Anthropic context-overflow error -> Claude Code reactive auto-compaction
        errorType = 'invalid_request_error';
        statusCode = 400;
    } else if (error.message.includes('401') || error.message.includes('UNAUTHENTICATED')) {
        errorType = 'authentication_error';
        statusCode = 401;
        errorMessage = 'Authentication failed. Make sure Antigravity is running with a valid token.';
    } else if (error.message.includes('429') || error.message.includes('RESOURCE_EXHAUSTED') || error.message.includes('QUOTA_EXHAUSTED') || error.message.toLowerCase().includes('rate-limited') || error.message.includes('Rate limited')) {
        errorType = 'rate_limit_error';
        statusCode = 429;

        // Try to extract the quota reset time or wait duration from the error
        const resetMatch = error.message.match(/quota will reset after ([\dh\dm\ds]+)/i) || error.message.match(/Shortest wait:\s*([\dh\dm\ds]+)/i);
        // Try to extract model from error formats like "Rate limited on <model>", "rate-limited for <model>", or JSON format
        const modelMatch = error.message.match(/rate-limited for ([^\s.]+)/i) || error.message.match(/Rate limited on ([^.]+)\./) || error.message.match(/"model":\s*"([^"]+)"/);
        const model = modelMatch ? modelMatch[1] : 'the model';

        if (resetMatch) {
            errorMessage = `RESOURCE_EXHAUSTED: You have exhausted your capacity on ${model}. Quota will reset after ${resetMatch[1]}.`;
        } else {
            errorMessage = `RESOURCE_EXHAUSTED: You have exhausted your capacity on ${model}. Please wait for your quota to reset.`;
        }
    } else if (error.message.includes('invalid_request_error') || error.message.includes('INVALID_ARGUMENT')) {
        errorType = 'invalid_request_error';
        statusCode = 400;

        // Catch Google CloudCode / Gemini token limit exceeded errors and translate to Anthropic's standard format.
        // Claude Code specifically checks for `/prompt is too long[^0-9]*(\d+)\s*tokens?\s*>(\d+)/i`
        // to trigger reactive auto-compaction rather than crashing subagents with an unhandled 400 error.
        // NOTE: Claude Code computes `gap = actualTokens - limitTokens` to decide how many message groups to summarize.
        // Reporting `limit + 1` gives `gap = 1`, which causes reactive compaction's summarize request to also exceed the limit!
        // Report a realistic 120k token overshoot so `hTe()` trims enough history on attempt 1.
        const tokenLimitMatch = error.message.match(/exceeds the maximum number of tokens allowed\s*(\d+)/i);
        if (tokenLimitMatch) {
            const limit = parseInt(tokenLimitMatch[1], 10);
            errorMessage = `prompt is too long: ${limit + 120000} tokens > ${limit} maximum`;
            logger.warn(`[Server] 🛡️ Translated upstream token limit error to Anthropic auto-compact format: "${errorMessage}"`);
        } else {
            const msgMatch = error.message.match(/"message":"([^"]+)"/);
            if (msgMatch) errorMessage = msgMatch[1];
        }
    } else if (error.message.includes('All endpoints failed')) {
        errorType = 'api_error';
        statusCode = 503;
        errorMessage = 'Unable to connect to Claude API. Check that Antigravity is running.';
    } else if (error.message.includes('PERMISSION_DENIED')) {
        errorType = 'permission_error';
        statusCode = 403;
        errorMessage = errorMessage;
    }

    return { errorType, statusCode, errorMessage };
}

// Request ID & Context tracking middleware
let _reqCounter = 0;
app.use((req, res, next) => {
    _reqCounter++;
    const shortId = (_reqCounter % 10000).toString().padStart(4, '0');
    const requestId = req.headers['x-request-id'] || `req_${shortId}`;
    res.setHeader('X-Request-Id', requestId);
    const store = { requestId, startTime: Date.now() };

    res.on('finish', () => {
        logContext.run(store, () => {
            const duration = Date.now() - store.startTime;
            const status = res.statusCode;
            const logMsg = `[${req.method}] ${req.originalUrl} ${status} (${duration}ms)`;

            if (req.originalUrl === '/api/event_logging/batch' || req.originalUrl.startsWith('/v1/messages/count_tokens') || req.originalUrl.startsWith('/.well-known/')) {
                if (logger.isDebugEnabled) logger.debug(logMsg);
            } else {
                if (status >= 500) logger.error(logMsg);
                else if (status >= 400) logger.warn(logMsg);
                else logger.info(logMsg);
            }
        });
    });

    logContext.run(store, () => {
        next();
    });
});

/**
 * Silent handler for Claude Code CLI root POST requests
 * Claude Code sends heartbeat/event requests to POST / which we don't need
 */
app.post('/', (req, res) => {
    res.status(200).json({ status: 'ok' });
});

/**
 * Test endpoint - Clear thinking signature cache
 * Used for testing cold cache scenarios in cross-model tests
 */
app.post('/test/clear-signature-cache', (req, res) => {
    clearThinkingSignatureCache();
    logger.debug('[Test] Cleared thinking signature cache');
    res.json({ success: true, message: 'Thinking signature cache cleared' });
});

/**
 * Health check endpoint - Detailed status
 * Returns status of all accounts including rate limits and model quotas
 */
app.get('/health', async (req, res) => {
    try {
        await ensureInitialized();
        const start = Date.now();

        // Get high-level status first
        const status = accountManager.getStatus();
        const allAccounts = accountManager.getAllAccounts();

        // Fetch quotas for each account in parallel to get detailed model info
        const accountDetails = await Promise.allSettled(
            allAccounts.map(async (account) => {
                // Check model-specific rate limits
                const activeModelLimits = Object.entries(account.modelRateLimits || {})
                    .filter(([_, limit]) => limit.isRateLimited && limit.resetTime > Date.now());
                const isRateLimited = activeModelLimits.length > 0;
                const soonestReset = activeModelLimits.length > 0
                    ? Math.min(...activeModelLimits.map(([_, l]) => l.resetTime))
                    : null;

                const baseInfo = {
                    email: account.email,
                    lastUsed: account.lastUsed ? new Date(account.lastUsed).toISOString() : null,
                    modelRateLimits: account.modelRateLimits || {},
                    rateLimitCooldownRemaining: soonestReset ? Math.max(0, soonestReset - Date.now()) : 0
                };

                // Skip invalid accounts for quota check
                if (account.isInvalid) {
                    const isBanned = account.isBanned ||
                                     account.invalidReason?.toLowerCase().includes('banned') || 
                                     account.invalidReason?.toLowerCase().includes('terms of service') ||
                                     account.invalidReason?.toLowerCase().includes('tos_violation');
                    return {
                        ...baseInfo,
                        status: isBanned ? 'banned' : 'invalid',
                        error: account.invalidReason,
                        models: {}
                    };
                }

                try {
                    const token = await accountManager.getTokenForAccount(account);
                    const projectId = account.subscription?.projectId || null;
                    const quotas = await getModelQuotas(token, projectId);

                    // Format quotas for readability
                    const formattedQuotas = {};
                    for (const [modelId, info] of Object.entries(quotas)) {
                        formattedQuotas[modelId] = {
                            remaining: info.remainingFraction !== null ? `${Math.round(info.remainingFraction * 100)}%` : 'N/A',
                            remainingFraction: info.remainingFraction,
                            resetTime: info.resetTime || null
                        };
                    }

                    return {
                        ...baseInfo,
                        status: isRateLimited ? 'rate-limited' : 'ok',
                        models: formattedQuotas
                    };
                } catch (error) {
                    if (error.message?.startsWith('ACCOUNT_BANNED:')) {
                        accountManager.markInvalid(account.email, 'Account banned — Gemini disabled for Terms of Service violation');
                        return {
                            ...baseInfo,
                            status: 'banned',
                            error: 'Account banned — Gemini disabled for Terms of Service violation',
                            models: {}
                        };
                    }
                    return {
                        ...baseInfo,
                        status: 'error',
                        error: error.message,
                        models: {}
                    };
                }
            })
        );

        // Process results
        const detailedAccounts = accountDetails.map((result, index) => {
            if (result.status === 'fulfilled') {
                return result.value;
            } else {
                const acc = allAccounts[index];
                return {
                    email: acc.email,
                    status: 'error',
                    error: result.reason?.message || 'Unknown error',
                    modelRateLimits: acc.modelRateLimits || {}
                };
            }
        });

        res.json({
            status: 'ok',
            timestamp: new Date().toISOString(),
            latencyMs: Date.now() - start,
            summary: status.summary,
            counts: {
                total: status.total,
                available: status.available,
                rateLimited: status.rateLimited,
                invalid: status.invalid
            },
            accounts: detailedAccounts
        });

    } catch (error) {
        logger.error('[API] Health check failed:', error);
        res.status(503).json({
            status: 'error',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

/**
 * Account limits endpoint - fetch quota/limits for all accounts × all models
 * Returns a table showing remaining quota and reset time for each combination
 * Use ?format=table for ASCII table output, default is JSON
 */
app.get('/account-limits', async (req, res) => {
    try {
        await ensureInitialized();
        const allAccounts = accountManager.getAllAccounts();
        const format = req.query.format || 'json';
        const includeHistory = req.query.includeHistory === 'true';

        // Fetch quotas for each account in parallel
        const results = await Promise.allSettled(
            allAccounts.map(async (account) => {
                // Skip invalid accounts
                if (account.isInvalid) {
                    const isBanned = account.isBanned ||
                                     account.invalidReason?.toLowerCase().includes('banned') || 
                                     account.invalidReason?.toLowerCase().includes('terms of service') ||
                                     account.invalidReason?.toLowerCase().includes('tos_violation');
                    return {
                        email: account.email,
                        status: isBanned ? 'banned' : 'invalid',
                        error: account.invalidReason,
                        subscription: account.subscription || { tier: 'unknown', projectId: null },
                        models: {}
                    };
                }

                // Handle Gemini BYOK Accounts (Free Tier limits)
                if (account.source === 'gemini-byok' || (account.apiKey && !account.refreshToken)) {
                    const { getByokQuotaInfo } = await import('./cloudcode/gemini-byok-streamer.js');
                    const quotas = {
                        'gemini-2.5-flash': getByokQuotaInfo(account, 'gemini-2.5-flash'),
                        'gemini-2.5-pro': getByokQuotaInfo(account, 'gemini-2.5-pro'),
                        'gemini-3.7-flash': getByokQuotaInfo(account, 'gemini-3.7-flash')
                    };
                    return {
                        email: account.email,
                        status: 'ok',
                        subscription: { tier: 'byok-free', projectId: null, detectedAt: Date.now() },
                        models: quotas
                    };
                }

                try {
                    const token = await accountManager.getTokenForAccount(account);

                    // Fetch subscription tier first to get project ID
                    const subscription = await getSubscriptionTier(token);

                    // Then fetch quotas with project ID for accurate quota info
                    const quotas = await getModelQuotas(token, subscription.projectId);

                    // Update account object with fresh data
                    account.subscription = {
                        tier: subscription.tier,
                        projectId: subscription.projectId,
                        detectedAt: Date.now()
                    };
                    account.quota = {
                        models: quotas,
                        lastChecked: Date.now()
                    };

                    // Save updated account data to disk (async, don't wait)
                    accountManager.saveToDisk().catch(err => {
                        logger.error('[Server] Failed to save account data:', err);
                    });

                    return {
                        email: account.email,
                        status: 'ok',
                        subscription: account.subscription,
                        models: quotas
                    };
                } catch (error) {
                    // Detect ToS ban from quota/subscription fetch and mark account invalid
                    if (error.message?.startsWith('ACCOUNT_BANNED:')) {
                        accountManager.markInvalid(account.email, 'Account banned — Gemini disabled for Terms of Service violation');
                        return {
                            email: account.email,
                            status: 'banned',
                            error: 'Account banned — Gemini disabled for Terms of Service violation',
                            subscription: account.subscription || { tier: 'unknown', projectId: null },
                            models: {}
                        };
                    }
                    return {
                        email: account.email,
                        status: 'error',
                        error: error.message,
                        subscription: account.subscription || { tier: 'unknown', projectId: null },
                        models: {}
                    };
                }
            })
        );

        // Process results
        const accountLimits = results.map((result, index) => {
            if (result.status === 'fulfilled') {
                return result.value;
            } else {
                return {
                    email: allAccounts[index].email,
                    status: 'error',
                    error: result.reason?.message || 'Unknown error',
                    models: {}
                };
            }
        });

        // Collect all unique model IDs
        const allModelIds = new Set();
        for (const account of accountLimits) {
            for (const modelId of Object.keys(account.models || {})) {
                allModelIds.add(modelId);
            }
        }

        const sortedModels = Array.from(allModelIds).sort();

        // Return ASCII table format
        if (format === 'table') {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');

            // Build table
            const lines = [];
            const timestamp = new Date().toLocaleString();
            lines.push(`Account Limits (${timestamp})`);

            // Get account status info
            const status = accountManager.getStatus();
            lines.push(`Accounts: ${status.total} total, ${status.available} available, ${status.rateLimited} rate-limited, ${status.invalid} invalid`);
            lines.push('');

            // Table 1: Account status
            const accColWidth = 25;
            const statusColWidth = 15;
            const lastUsedColWidth = 25;
            const resetColWidth = 25;

            let accHeader = 'Account'.padEnd(accColWidth) + 'Status'.padEnd(statusColWidth) + 'Last Used'.padEnd(lastUsedColWidth) + 'Quota Reset';
            lines.push(accHeader);
            lines.push('─'.repeat(accColWidth + statusColWidth + lastUsedColWidth + resetColWidth));

            for (const acc of status.accounts) {
                const shortEmail = acc.email.split('@')[0].slice(0, 22);
                const lastUsed = acc.lastUsed ? new Date(acc.lastUsed).toLocaleString() : 'never';

                // Get status and error from accountLimits
                const accLimit = accountLimits.find(a => a.email === acc.email);
                let accStatus;
                if (acc.isInvalid) {
                    accStatus = 'invalid';
                } else if (accLimit?.status === 'error') {
                    accStatus = 'error';
                } else {
                    // Count exhausted models (0% or null remaining)
                    const models = accLimit?.models || {};
                    const modelCount = Object.keys(models).length;
                    const exhaustedCount = Object.values(models).filter(
                        q => q.remainingFraction === 0 || q.remainingFraction === null
                    ).length;

                    if (exhaustedCount === 0) {
                        accStatus = 'ok';
                    } else {
                        accStatus = `(${exhaustedCount}/${modelCount}) limited`;
                    }
                }

                // Get reset time from quota API
                const claudeModel = sortedModels.find(m => m.includes('claude'));
                const quota = claudeModel && accLimit?.models?.[claudeModel];
                const resetTime = quota?.resetTime
                    ? new Date(quota.resetTime).toLocaleString()
                    : '-';

                let row = shortEmail.padEnd(accColWidth) + accStatus.padEnd(statusColWidth) + lastUsed.padEnd(lastUsedColWidth) + resetTime;

                // Add error on next line if present
                if (accLimit?.error) {
                    lines.push(row);
                    lines.push('  └─ ' + accLimit.error);
                } else {
                    lines.push(row);
                }
            }
            lines.push('');

            // Calculate column widths - need more space for reset time info
            const modelColWidth = Math.max(28, ...sortedModels.map(m => m.length)) + 2;
            const accountColWidth = 30;

            // Header row
            let header = 'Model'.padEnd(modelColWidth);
            for (const acc of accountLimits) {
                const shortEmail = acc.email.split('@')[0].slice(0, 26);
                header += shortEmail.padEnd(accountColWidth);
            }
            lines.push(header);
            lines.push('─'.repeat(modelColWidth + accountLimits.length * accountColWidth));

            // Data rows
            for (const modelId of sortedModels) {
                let row = modelId.padEnd(modelColWidth);
                for (const acc of accountLimits) {
                    const quota = acc.models?.[modelId];
                    let cell;
                    if (acc.status !== 'ok' && acc.status !== 'rate-limited') {
                        cell = `[${acc.status}]`;
                    } else if (!quota) {
                        cell = '-';
                    } else if (quota.remainingFraction === 0 || quota.remainingFraction === null) {
                        // Show reset time for exhausted models
                        if (quota.resetTime) {
                            const resetMs = new Date(quota.resetTime).getTime() - Date.now();
                            if (resetMs > 0) {
                                cell = `0% (wait ${formatDuration(resetMs)})`;
                            } else {
                                cell = '0% (resetting...)';
                            }
                        } else {
                            cell = '0% (exhausted)';
                        }
                    } else {
                        const pct = Math.round(quota.remainingFraction * 100);
                        cell = `${pct}%`;
                    }
                    row += cell.padEnd(accountColWidth);
                }
                lines.push(row);
            }

            return res.send(lines.join('\n'));
        }

        // Get account metadata from AccountManager
        const accountStatus = accountManager.getStatus();
        const accountMetadataMap = new Map(
            accountStatus.accounts.map(a => [a.email, a])
        );

        // Build response data
        const responseData = {
            timestamp: new Date().toLocaleString(),
            totalAccounts: allAccounts.length,
            models: sortedModels,
            modelConfig: config.modelMapping || {},
            globalQuotaThreshold: config.globalQuotaThreshold || 0,
            accounts: accountLimits.map(acc => {
                // Merge quota data with account metadata
                const metadata = accountMetadataMap.get(acc.email) || {};
                const isBanned = metadata.isBanned ||
                                 acc.status === 'banned' ||
                                 metadata.invalidReason?.toLowerCase().includes('banned') ||
                                 metadata.invalidReason?.toLowerCase().includes('terms of service') ||
                                 metadata.invalidReason?.toLowerCase().includes('tos_violation');
                return {
                    email: acc.email,
                    status: isBanned ? 'banned' : acc.status,
                    isBanned: isBanned || undefined,
                    error: acc.error || null,
                    // Include metadata from AccountManager (WebUI needs these)
                    source: metadata.source || 'unknown',
                    mode: metadata.mode || metadata.byokMode || null,
                    hasByokKey: metadata.hasByokKey || !!(metadata.byokApiKey || (metadata.source === 'gemini-byok' && metadata.apiKey)),
                    byokApiKey: metadata.byokApiKey || (metadata.source === 'gemini-byok' ? metadata.apiKey : null),
                    apiKey: metadata.apiKey || metadata.byokApiKey || null,
                    byokMode: metadata.byokMode || metadata.mode || null,
                    enabled: metadata.enabled !== false,
                    projectId: metadata.projectId || null,
                    gcpProject: metadata.gcpProject || null,
                    isInvalid: metadata.isInvalid || false,
                    invalidReason: metadata.invalidReason || null,
                    verifyUrl: metadata.verifyUrl || null,
                    lastUsed: metadata.lastUsed || null,
                    modelRateLimits: metadata.modelRateLimits || {},
                    // Quota threshold settings
                    quotaThreshold: metadata.quotaThreshold,
                    modelQuotaThresholds: metadata.modelQuotaThresholds || {},
                    // BYOK spend cap & cost tracking
                    spendCapUsd: metadata.spendCapUsd ?? null,
                    currentSpendUsd: metadata.currentSpendUsd || 0,
                    isSpendCapped: !!metadata.isSpendCapped,
                    spendStats: metadata.spendStats || null,
                    // Subscription data (new)
                    subscription: acc.subscription || metadata.subscription || { tier: 'unknown', projectId: null },
                    // Quota limits
                    limits: Object.fromEntries(
                        sortedModels.map(modelId => {
                            const quota = acc.models?.[modelId];
                            if (!quota) {
                                return [modelId, null];
                            }
                            return [modelId, {
                                remaining: quota.remainingFraction !== null
                                    ? `${Math.round(quota.remainingFraction * 100)}%`
                                    : 'N/A',
                                remainingFraction: quota.remainingFraction,
                                resetTime: quota.resetTime || null,
                                category: quota.category || null,
                                rpmUsed: quota.rpmUsed,
                                rpmLimit: quota.rpmLimit,
                                rpdUsed: quota.rpdUsed,
                                rpdLimit: quota.rpdLimit,
                                tpmUsed: quota.tpmUsed,
                                tpmLimit: quota.tpmLimit,
                                isRateLimited: quota.isRateLimited
                            }];
                        })
                    )
                };
            })
        };

        // Include active session routing and quota analytics
        responseData.sessions = sessionRouter.getAllSessions(accountManager);

        // Include real-time system telemetry & AutoExacto benchmarks
        responseData.telemetry = telemetry.getMetrics();

        // Optionally include usage history (for dashboard performance optimization)
        if (includeHistory) {
            responseData.history = usageStats.getHistory();
        }

        res.json(responseData);
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * GET /api/benchmarks - Real-time system telemetry & AutoExacto benchmarks
 */
app.get('/api/benchmarks', (req, res) => {
    try {
        res.json({
            status: 'ok',
            telemetry: telemetry.getMetrics()
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * GET /api/analytics/fallbacks - Model fallback & security-filter analytics
 */
app.get('/api/analytics/fallbacks', (req, res) => {
    try {
        const metrics = telemetry.getMetrics();
        res.json({
            status: 'ok',
            fallbackEnabled: FALLBACK_ENABLED,
            copilotFallbackEnabled: !!getCopilotFallbackConfig(),
            totalTurns: metrics.totalTurns,
            fallbackAnalytics: metrics.fallbackAnalytics
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * GET /api/sessions - Real-time session analytics
 */
app.get('/api/sessions', async (req, res) => {
    try {
        await ensureInitialized();
        res.json({
            status: 'ok',
            sessions: sessionRouter.getAllSessions(accountManager)
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * Force token refresh endpoint
 */
app.post('/refresh-token', async (req, res) => {
    try {
        await ensureInitialized();
        // Clear all caches
        accountManager.clearTokenCache();
        accountManager.clearProjectCache();
        // Force refresh default token
        const token = await forceRefresh();
        res.json({
            status: 'ok',
            message: 'Token caches cleared and refreshed',
            tokenPrefix: token.substring(0, 10) + '...'
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            error: error.message
        });
    }
});

/**
 * List models endpoint (OpenAI-compatible format)
 */
app.get('/v1/models', async (req, res) => {
    if (!ANTIGRAVITY_ACCESS_ENABLED) {
        const models = Object.values(config.upstreams || {})
            .filter(up => up.enabled !== false && up.models?.length && up.targetModel)
            .map(up => ({ id: up.targetModel, object: 'model' }));
        return res.json({ object: 'list', data: models });
    }
    try {
        await ensureInitialized();
        const { account } = accountManager.selectAccount();
        if (!account) {
            return res.status(503).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: 'No accounts available'
                }
            });
        }
        const token = await accountManager.getTokenForAccount(account);
        const models = await listModels(token);
        res.json(models);
    } catch (error) {
        logger.error('[API] Error listing models:', error);
        res.status(500).json({
            type: 'error',
            error: {
                type: 'api_error',
                message: error.message
            }
        });
    }
});

/**
 * Count tokens endpoint - Anthropic Messages API compatible
 * Uses local tokenization with official tokenizers (@anthropic-ai/tokenizer for Claude, @lenml/tokenizer-gemini for Gemini)
 */
app.post('/v1/messages/count_tokens', (req, res) => {
    res.status(501).json({
        type: 'error',
        error: {
            type: 'not_implemented',
            message: 'Token counting is not implemented. Use /v1/messages with max_tokens or configure your client to skip token counting.'
        }
    });
});

/**
 * Main messages endpoint - Anthropic Messages API compatible
 */


/**
 * Anthropic-compatible Messages API
 * POST /v1/messages
 */
app.post('/v1/messages', async (req, res) => {
    try {
        // Ensure account manager is initialized
        await ensureInitialized();

        const {
            model,
            messages,
            stream,
            system,
            max_tokens,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature
        } = req.body;

        // Resolve model mapping if configured or use built-in aliases
        let requestedModel = model || 'gemini-4-hydrogen-high';

        // 1. Check Subagent Dedicated Router
        let targetUpstream = null;
        if (isSubagentRequest(req)) {
            const subagentUpstream = getSubagentUpstream();
            if (subagentUpstream) {
                targetUpstream = subagentUpstream;
                if (subagentUpstream.overrideModel) {
                    requestedModel = subagentUpstream.overrideModel;
                }
                logger.info(`[API] 🤖 Routing subagent to upstream "${subagentUpstream.name}" (model=${requestedModel})`);
            }
        }

        // 1b. Compaction routing: every /compact / auto-compact summarization goes through one configured model
        // (default Gemini 4 Hydrogen), overriding the session model, a strata/custom upstream and subagent routing.
        const compactCfg = config.compactRouting || {};
        if (compactCfg.enabled !== false && /^gemini-/i.test(compactCfg.model || '') && isCompactRequest(messages)) {
            // A session that runs on Strata compacts on Strata too (set compactRouting.keepOnStrata=false to override).
            const compactSessionUpstream = targetUpstream || findUpstreamForModel(requestedModel);
            if (compactCfg.keepOnStrata !== false && compactSessionUpstream?.name === 'strata') {
                logger.info(`[API] 🗜️ Compaction request detected on a Strata session: keeping it on Strata (${requestedModel})`);
            } else {
                logger.info(`[API] 🗜️ Compaction request detected: ${requestedModel} -> ${compactCfg.model}`);
                requestedModel = compactCfg.model;
                targetUpstream = null;
            }
        }

        // 2. Dynamic Upstream Provider Check (e.g. Strata for strata*/swift*, CheaperInference for GLM / Qwen / etc.)
        // Flag: always route to GitHub Copilot (copilot-api, fusion-standard), bypassing Google
        let customUpstream = targetUpstream || (isAlwaysCopilot() ? getCopilotUpstream() : findUpstreamForModel(requestedModel));
        // Flag upstreams.<name>.viaGemini: serve this upstream's models through the Gemini path instead
        // (explicit subagentRouting targets are left alone).
        if (customUpstream && !targetUpstream) {
            const viaGemini = getViaGeminiModel(customUpstream);
            if (viaGemini) {
                logger.info(`[API] 🔁 Upstream "${customUpstream.name}" flagged viaGemini: ${requestedModel} -> ${viaGemini} (Gemini path)`);
                requestedModel = viaGemini;
                customUpstream = null;
            }
        }
        if (customUpstream) {
            if (!messages || !Array.isArray(messages)) {
                return res.status(400).json({
                    type: 'error',
                    error: {
                        type: 'invalid_request_error',
                        message: 'messages is required and must be an array'
                    }
                });
            }

            const request = {
                model: requestedModel,
                messages,
                max_tokens: max_tokens || 4096,
                stream,
                system,
                tools,
                tool_choice,
                thinking,
                top_p,
                top_k,
                temperature
            };

            const promptPreview = messages.length > 0
                ? (typeof messages[messages.length - 1]?.content === 'string'
                    ? messages[messages.length - 1].content.slice(0, 80).replace(/\n/g, ' ')
                    : JSON.stringify(messages[messages.length - 1]?.content || '').slice(0, 80))
                : '(empty)';
            logger.info(`[API] 📥 Request -> Upstream "${customUpstream.name}": model=${request.model} | msgs=${messages.length} | stream=${!!stream}`);

            if (stream) {
                const streamStart = Date.now();
                try {
                    const generator = streamCustomUpstream(request, customUpstream);
                    const firstResult = await generator.next();

                    res.status(200);
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    res.setHeader('X-Accel-Buffering', 'no');
                    res.flushHeaders();

                    let eventCount = 0;
                    if (!firstResult.done && firstResult.value) {
                        eventCount++;
                        res.write(`event: ${firstResult.value.type}\ndata: ${JSON.stringify(firstResult.value)}\n\n`);
                        if (res.flush) res.flush();
                    }

                    for await (const event of generator) {
                        if (event) {
                            eventCount++;
                            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                            if (res.flush) res.flush();
                        }
                    }

                    const totalStreamDuration = Date.now() - streamStart;
                    logger.info(`[API] 📤 Upstream stream complete: ${eventCount} SSE events sent in ${totalStreamDuration}ms for "${promptPreview}"`);
                    return res.end();
                } catch (error) {
                    if (!res.headersSent) {
                        logger.error(`[API] ❌ Upstream error before headers sent:`, error.message);
                        
                        // Check if upstream threw a context length / prompt too long error
                        const errMsg = error.message || '';
                        let statusCode = 500;
                        let errorType = 'api_error';
                        let formattedMessage = errMsg;

                        if (
                            errMsg.includes('context window') ||
                            errMsg.includes('prompt is too long') ||
                            errMsg.includes('leaves no room to answer') ||
                            errMsg.includes('request exceeds')
                        ) {
                            statusCode = 400;
                            errorType = 'invalid_request_error';
                            const stdMatch = errMsg.match(/prompt is too long:\s*(\d+)\s*tokens?\s*>\s*(\d+)/i);
                            const tokensMatch = errMsg.match(/prompt\s*\((\d+)\s*tokens?\).*context\s*\((\d+)\)/i);
                            if (stdMatch || tokensMatch) {
                                const m = stdMatch || tokensMatch;
                                const rawActual = parseInt(m[1], 10);
                                const limit = parseInt(m[2], 10);
                                // Ensure at least an 80k gap so Claude Code's reactive compactor hTe() trims enough rounds in attempt 1
                                const actual = Math.max(rawActual, limit + 80000);
                                formattedMessage = `prompt is too long: ${actual} tokens > ${limit} maximum`;
                            } else {
                                formattedMessage = `prompt is too long: 500000 tokens > 380000 maximum`;
                            }
                        }

                        if (statusCode === 500) {
                            const cls = classifyUpstreamStatus(errMsg);
                            if (cls) { statusCode = cls.statusCode; errorType = cls.errorType; }
                        }

                        return res.status(statusCode).json({
                            type: 'error',
                            error: {
                                type: errorType,
                                message: formattedMessage
                            }
                        });
                    } else {
                        logger.error(`[API] ❌ Upstream stream error:`, error.message);
                        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: error.message } })}\n\n`);
                        return res.end();
                    }
                }
            } else {
                try {
                    const response = await sendCustomUpstream(request, customUpstream);
                    return res.json(response);
                } catch (error) {
                    logger.error(`[API] ❌ Upstream error:`, error.message);
                    const cls = classifyUpstreamStatus(error.message) || { statusCode: 500, errorType: 'api_error' };
                    return res.status(cls.statusCode).json({
                        type: 'error',
                        error: {
                            type: cls.errorType,
                            message: error.message
                        }
                    });
                }
            }
        }
        if (!ANTIGRAVITY_ACCESS_ENABLED) {
            return res.status(400).json({ type: 'error', error: {
                type: 'invalid_request_error', message: 'No configured upstream matches this model. Antigravity routing is disabled.'
            } });
        }
        const sessionKey = extractSessionKey(req.body);
        // Strip Claude Code context suffix like "[1m]" if present
        requestedModel = requestedModel.replace(/\[\d+[mk]\]$/i, '');

        // 0. Filter-Pinned Session Override: If this session previously triggered a content/safety filter
        // on Gemini 4 Hydrogen, stick to the pinned Gemini 3.8 Flash model for the rest of the session!
        const pinnedSessionModel = (sessionKey && sessionKey !== 'anon') ? sessionRouter.getActivePin(sessionKey) : null;
        if (pinnedSessionModel && pinnedSessionModel.includes('3.8-flash') && modelSplitter.isFlashCandidate(requestedModel)) {
            logger.info(`[Server] 🛡️ Session ${sessionKey} is filter-pinned to ${pinnedSessionModel} (bypassing Hydrogen redirect for ${requestedModel})`);
            telemetry.recordFilterBypass({ sessionKey });
            requestedModel = pinnedSessionModel;
            if (!req.body.thinking) {
                if (requestedModel.endsWith('-low')) {
                    req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
                } else if (requestedModel.endsWith('-medium') || requestedModel.endsWith('-med')) {
                    req.body.thinking = { type: 'enabled', budget_tokens: 16000 };
                } else {
                    req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
                }
            }
        } else {
            const modelMapping = config.modelMapping || {};
            if (modelMapping[requestedModel] && modelMapping[requestedModel].mapping) {
                const targetModel = modelMapping[requestedModel].mapping;
                logger.info(`[Server] Mapping model ${requestedModel} -> ${targetModel}`);
                requestedModel = targetModel;
            }
        }

        if (pinnedSessionModel && pinnedSessionModel.includes('3.8-flash') && requestedModel === pinnedSessionModel) {
            // Already resolved to filter-pinned 3.8-flash model
        } else if (
            requestedModel === 'claude-sonnet-5-5-low' ||
            requestedModel === 'claude-low' ||
            requestedModel === 'claude-sonnet-low'
        ) {
            requestedModel = 'claude-sonnet-5-5-low';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
        } else if (
            requestedModel === 'claude-sonnet-5-5-medium' ||
            requestedModel === 'claude-med' ||
            requestedModel === 'claude-medium' ||
            requestedModel === 'claude-sonnet-medium' ||
            requestedModel === 'claude-sonnet-med'
        ) {
            requestedModel = 'claude-sonnet-5-5-medium';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 16000 };
        } else if (
            requestedModel === 'claude-sonnet-5-5-high' ||
            requestedModel === 'claude-high' ||
            requestedModel === 'claude-sonnet-high'
        ) {
            requestedModel = 'claude-sonnet-5-5-high';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
        } else if (
            requestedModel === 'claude-xhigh' ||
            requestedModel === 'claude-opus-xhigh' ||
            requestedModel === 'claude-opus-5-5-xhigh'
        ) {
            // xhigh: proxy-level tier. Upstream model is opus-5-5-high with an enlarged thinking budget.
            requestedModel = 'claude-opus-5-5-high';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 48000 };
        } else if (requestedModel === 'claude-sonnet-5-5-xhigh' || requestedModel === 'claude-sonnet-xhigh') {
            requestedModel = 'claude-sonnet-5-5-high';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 48000 };
        } else if (requestedModel === 'claude-opus-5-5-low' || requestedModel === 'claude-opus-low') {
            requestedModel = 'claude-opus-5-5-low';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
        } else if (requestedModel === 'claude-opus-5-5-medium' || requestedModel === 'claude-opus-med' || requestedModel === 'claude-opus-medium') {
            requestedModel = 'claude-opus-5-5-medium';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 16000 };
        } else if (
            requestedModel === 'claude-opus-5-5-high' ||
            requestedModel.startsWith('claude-opus') || 
            requestedModel.includes('opus')
        ) {
            // Route Claude Opus requests to Antigravity claude-opus-5-5-high
            requestedModel = 'claude-opus-5-5-high';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
        } else if (
            requestedModel.startsWith('claude-sonnet') || 
            requestedModel.includes('sonnet') || 
            requestedModel.includes('claude-3-7') || 
            requestedModel.includes('claude-3.7') || 
            requestedModel.includes('claude-3-5') || 
            requestedModel.includes('claude-3.5') ||
            requestedModel.startsWith('claude-haiku') ||
            requestedModel.includes('haiku') ||
            requestedModel === 'claude'
        ) {
            // Route Claude Sonnet (including 4.6) / Haiku requests to Antigravity claude-sonnet-5-5-low
            requestedModel = 'claude-sonnet-5-5-low';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
        } else if (
            requestedModel === 'gemini-4-argon-low' ||
            requestedModel === 'argon-low'
        ) {
            requestedModel = 'gemini-4-argon-low';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
        } else if (
            requestedModel === 'gemini-4-argon-medium' ||
            requestedModel === 'gemini-4-argon-med' ||
            requestedModel === 'argon-medium' ||
            requestedModel === 'argon-med'
        ) {
            requestedModel = 'gemini-4-argon-medium';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 16000 };
        } else if (
            requestedModel === 'gemini-4-argon-high' ||
            requestedModel === 'gemini-4-argon' ||
            requestedModel === 'argon-high' ||
            requestedModel === 'argon'
        ) {
            requestedModel = 'gemini-4-argon-high';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
        } else if (
            requestedModel === 'gemini-4-hydrogen-low' ||
            requestedModel === 'hydrogen-low'
        ) {
            requestedModel = 'gemini-4-hydrogen-low';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
        } else if (
            requestedModel === 'gemini-4-hydrogen-medium' ||
            requestedModel === 'gemini-4-hydrogen-med' ||
            requestedModel === 'hydrogen-medium' ||
            requestedModel === 'hydrogen-med'
        ) {
            requestedModel = 'gemini-4-hydrogen-medium';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 16000 };
        } else if (
            requestedModel === 'gemini-4-hydrogen-xhigh' ||
            requestedModel === 'hydrogen-xhigh'
        ) {
            requestedModel = 'gemini-4-hydrogen-xhigh';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
        } else if (
            requestedModel === 'gemini-4-hydrogen-high' ||
            requestedModel === 'gemini-4-hydrogen' ||
            requestedModel === 'hydrogen-high' ||
            requestedModel === 'hydrogen'
        ) {
            requestedModel = 'gemini-4-hydrogen-high';
            if (!req.body.thinking) req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
        } else if (/^gemini-4-neon-(low|medium|high|xhigh)$/.test(requestedModel)) {
            // Gemini 4 Neon: same default thinking budgets per tier as Hydrogen
            if (!req.body.thinking) {
                const budget = requestedModel.endsWith('-low') ? 4096 : (requestedModel.endsWith('-medium') ? 16000 : 32000);
                req.body.thinking = { type: 'enabled', budget_tokens: budget };
            }
        } else if (modelSplitter.isFlashCandidate(requestedModel)) {
            // Configure thinking budget based on requested thinking variant if not explicitly set
            if (!req.body.thinking) {
                if (requestedModel.endsWith('-low') || requestedModel === 'flash-low') {
                    req.body.thinking = { type: 'enabled', budget_tokens: 4096 };
                } else if (requestedModel.endsWith('-medium') || requestedModel.endsWith('-med') || requestedModel === 'flash-med' || requestedModel === 'flash-medium') {
                    req.body.thinking = { type: 'enabled', budget_tokens: 16000 };
                } else if (requestedModel.endsWith('-high') || requestedModel.endsWith('-xhigh') || requestedModel === 'gemini-3.8-flash' || requestedModel === 'gemini-3.8-flash-tiered' || requestedModel === 'gemini-3.7-flash' || requestedModel === 'flash-high') {
                    req.body.thinking = { type: 'enabled', budget_tokens: 32000 };
                }
            }
            // Redirect 3.8-flash / 3.7-flash requests to gemini-4-hydrogen
            const prevModel = requestedModel;
            requestedModel = modelSplitter.resolveModel(requestedModel, sessionKey);
            if (prevModel !== requestedModel) {
                logger.info(`[Server] Redirecting ${prevModel} -> ${requestedModel}`);
            }
        }

        let modelId = requestedModel;

        // Validate model ID before processing (non-fatal if validation account token fails)
        try {
            const { account: validationAccount } = accountManager.selectAccount(modelId);
            if (validationAccount) {
                const token = await accountManager.getTokenForAccount(validationAccount);
                const projectId = validationAccount.subscription?.projectId || null;
                const valid = await isValidModel(modelId, token, projectId);

                if (!valid) {
                    const fallback = 'gemini-4-hydrogen-high';
                    logger.warn(`[Server] Model ${modelId} not in valid list, falling back to ${fallback}`);
                    modelId = fallback;
                }
            }
        } catch (valErr) {
            logger.warn(`[Server] Model validation skipped due to token error: ${valErr.message}`);
        }

        // Optimistic Retry: If ALL accounts are rate-limited for this model, reset them to force a fresh check.
        // If we have some available accounts, we try them first.
        if (accountManager.isAllRateLimited(modelId)) {
            logger.warn(`[Server] All accounts rate-limited for ${modelId}. Resetting state for optimistic retry.`);
            accountManager.resetAllRateLimits();
        }

        // Validate required fields
        if (!messages || !Array.isArray(messages)) {
            return res.status(400).json({
                type: 'error',
                error: {
                    type: 'invalid_request_error',
                    message: 'messages is required and must be an array'
                }
            });
        }

        // Filter out "count" requests (often automated background checks)
        if (messages.length === 1 && messages[0].content === 'count') {
            return res.json({});
        }

        // Build the request object
        const request = {
            model: modelId,
            messages,
            max_tokens: max_tokens || 4096,
            stream,
            system,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature
        };

        const promptPreview = messages.length > 0
            ? (typeof messages[messages.length - 1]?.content === 'string'
                ? messages[messages.length - 1].content.slice(0, 80).replace(/\n/g, ' ')
                : JSON.stringify(messages[messages.length - 1]?.content || '').slice(0, 80))
            : '(empty)';
        const toolsCount = tools?.length || 0;
        logger.info(`[API] 📥 Request: model=${request.model} | msgs=${messages.length} | tools=${toolsCount} | prompt="${promptPreview}" | stream=${!!stream}`);

        // Abort upstream work (Google retries, Strata prefill) if the client disconnects / gives up.
        const clientAbort = new AbortController();
        res.on('close', () => { if (!res.writableEnded) clientAbort.abort(); });
        attachClientSignal(request, clientAbort.signal);

        if (stream) {
            // Handle streaming response
            // Do NOT flush headers immediately. We need to wait for the first chunk
            // to ensure we don't send a 200 OK if the upstream fails immediately (e.g. 429/503).
            const streamStart = Date.now();

            // Keepalive: Google buffers long "thinking" and sends nothing for minutes (observed TTFT 300s+), while
            // Claude Code treats ~5 min of silence as a dead stream. After `afterMs` of silence we flush the SSE
            // headers (HTTP 200) and then send Anthropic-style `ping` events every `everyMs`. Quick failures (<afterMs)
            // still return a proper HTTP error status; later ones surface as an SSE `error` event (handled below).
            const kaCfg = config.streamKeepAlive || {};
            const kaEnabled = kaCfg.enabled !== false;
            const kaAfterMs = kaCfg.afterMs ?? 20000;
            const kaEveryMs = kaCfg.everyMs ?? 15000;
            let lastWrite = Date.now();
            const openSse = () => {
                if (res.headersSent) return;
                res.status(200);
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                res.setHeader('X-Accel-Buffering', 'no');
                res.flushHeaders();
            };
            const sseWrite = (event) => {
                lastWrite = Date.now();
                res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
                if (res.flush) res.flush();
            };
            const kaTimer = kaEnabled ? setInterval(() => {
                if (res.writableEnded || res.destroyed) return;
                const idle = Date.now() - lastWrite;
                if (idle < (res.headersSent ? kaEveryMs : kaAfterMs)) return;
                if (!res.headersSent) logger.info(`[API] ⏳ No upstream data for ${Math.round(idle / 1000)}s -> opening SSE + keepalive pings`);
                openSse();
                sseWrite({ type: 'ping' });
            }, 2000) : null;
            try {
                // Initialize the generator
                let generator = sendMessageStream(request, accountManager, FALLBACK_ENABLED);
                
                // BUFFERING STRATEGY:
                // Pull the first event *before* sending headers. 
                // If this throws, we can safely send a 4xx/5xx error JSON.
                let firstResult;
                try {
                    firstResult = await generator.next();
                } catch (googleError) {
                    // Google path exhausted before any byte was sent -> last-resort chain (Copilot -> Strata)
                    if (hasLastResortFallback(request, googleError)) {
                        generator = streamLastResortChain(request, googleError, sessionKey);
                        firstResult = await generator.next();
                    } else {
                        throw googleError;
                    }
                }

                // If we get here, the stream started successfully.
                openSse();

                let eventCount = 0;
                // If the generator isn't done, send the first chunk
                if (!firstResult.done) {
                    eventCount++;
                    sseWrite(firstResult.value);
                }

                // Continue with the rest of the stream
                for await (const event of generator) {
                    eventCount++;
                    sseWrite(event);
                }
                
                const totalStreamDuration = Date.now() - streamStart;
                logger.info(`[API] 📤 Stream complete: ${eventCount} SSE events sent in ${totalStreamDuration}ms for "${promptPreview}"`);
                res.end();

            } catch (error) {
                // If we haven't sent headers yet, we can send a proper error status
                if (!res.headersSent) {
                    logger.error(`[API] ❌ Stream error before headers sent (${Date.now() - streamStart}ms):`, error.message);
                    const { errorType, statusCode, errorMessage } = parseError(error);
                    
                    return res.status(statusCode).json({
                        type: 'error',
                        error: {
                            type: errorType,
                            message: errorMessage
                        }
                    });
                } else {
                    logger.error(`[API] ❌ Stream error during transmission (${Date.now() - streamStart}ms):`, error.message);
                    const { errorType, errorMessage } = parseError(error);
                    res.write(`event: error\ndata: ${JSON.stringify({
                        type: 'error',
                        error: { type: errorType, message: errorMessage }
                    })}\n\n`);
                    res.end();
                }
            } finally {
                if (kaTimer) clearInterval(kaTimer);
            }
            return;
        } else {
            // Handle non-streaming response
            let response;
            try {
                response = await sendMessage(request, accountManager, FALLBACK_ENABLED);
            } catch (googleError) {
                if (hasLastResortFallback(request, googleError)) {
                    response = await sendLastResortChain(request, googleError, sessionKey);
                } else {
                    throw googleError;
                }
            }
            res.json(response);
        }

    } catch (error) {
        logger.error('[API] Error:', error);

        let { errorType, statusCode, errorMessage } = parseError(error);

        // For auth errors, try to refresh token
        if (errorType === 'authentication_error') {
            logger.warn('[API] Token might be expired, attempting refresh...');
            try {
                accountManager.clearProjectCache();
                accountManager.clearTokenCache();
                await forceRefresh();
                errorMessage = 'Token was expired and has been refreshed. Please retry your request.';
            } catch (refreshError) {
                errorMessage = 'Could not refresh token. Make sure Antigravity is running.';
            }
        }

        logger.warn(`[API] Returning error response: ${statusCode} ${errorType} - ${errorMessage}`);

        // Check if headers have already been sent (for streaming that failed mid-way)
        if (res.headersSent) {
            logger.warn('[API] Headers already sent, writing error as SSE event');
            res.write(`event: error\ndata: ${JSON.stringify({
                type: 'error',
                error: { type: errorType, message: errorMessage }
            })}\n\n`);
            res.end();
        } else {
            if (error?.retryInMs) res.setHeader('retry-after', String(Math.max(1, Math.ceil(error.retryInMs / 1000))));
            res.status(statusCode).json({
                type: 'error',
                error: {
                    type: errorType,
                    message: errorMessage
                }
            });
        }
    }
});

/**
 * Catch-all for unsupported endpoints
 */
usageStats.setupRoutes(app);

app.use('*', (req, res) => {
    // Log 404s (use originalUrl since wildcard strips req.path)
    if (logger.isDebugEnabled) {
        logger.debug(`[API] 404 Not Found: ${req.method} ${req.originalUrl}`);
    }
    res.status(404).json({
        type: 'error',
        error: {
            type: 'not_found_error',
            message: `Endpoint ${req.method} ${req.originalUrl} not found`
        }
    });
});

export default app;