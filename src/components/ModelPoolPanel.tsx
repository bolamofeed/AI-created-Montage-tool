import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  FlaskConical,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type {
  DiscoveredGeminiModel,
  ModelPoolConfig,
  OpenAICompatibleProvider,
  PoolChainEntry,
  PoolEventLogItem,
  QuotaRecord,
  TaskChainName,
} from '../types/modelPool.ts';
import {
  createInitialQuotaRecord,
  formatPacificResetTime,
  quotaKey,
} from '../utils/quotaTracker.ts';

interface ModelPoolPanelProps {
  discoveredModels: DiscoveredGeminiModel[];
  hasGeminiKey: boolean;
  discoveryLoading: boolean;
  discoveryError: string | null;
  onRefreshModels: () => void;
  pool: ModelPoolConfig;
  onUpdatePool: (next: ModelPoolConfig) => void;
  onResetDefaults: () => void;
  quotaMap: Record<string, QuotaRecord>;
  onUpdateQuotaMap: (next: Record<string, QuotaRecord>) => void;
  events: PoolEventLogItem[];
  onClearEvents: () => void;
}

const CHAIN_META: Record<
  TaskChainName,
  { label: string; subtitle: string; allowExternal: boolean }
> = {
  videoAnalysis: {
    label: 'videoAnalysis',
    subtitle: 'Gemini only (shares Files API upload)',
    allowExternal: false,
  },
  textAnalysis: {
    label: 'textAnalysis',
    subtitle: 'Gemini + optional OpenAI-compatible providers',
    allowExternal: true,
  },
  chatRefine: {
    label: 'chatRefine',
    subtitle: 'Cheapest first (patch edits & AI chat)',
    allowExternal: true,
  },
};

export const ModelPoolPanel: React.FC<ModelPoolPanelProps> = ({
  discoveredModels,
  hasGeminiKey,
  discoveryLoading,
  discoveryError,
  onRefreshModels,
  pool,
  onUpdatePool,
  onResetDefaults,
  quotaMap,
  onUpdateQuotaMap,
  events,
  onClearEvents,
}) => {
  const [activeChain, setActiveChain] = useState<TaskChainName>('videoAnalysis');
  const [selectedAddKey, setSelectedAddKey] = useState<string>('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Custom provider form state
  const [showAddProvider, setShowAddProvider] = useState(false);
  const [provName, setProvName] = useState('');
  const [provBaseUrl, setProvBaseUrl] = useState('https://api.groq.com/openai/v1');
  const [provModelName, setProvModelName] = useState('');
  const [provEnvVar, setProvEnvVar] = useState('GROQ_API_KEY');
  const [provTpm, setProvTpm] = useState(12000);
  const [envStatus, setEnvStatus] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<
    Record<
      string,
      { loading: boolean; ok?: boolean; message: string; arabicReply?: string; latencyMs?: number }
    >
  >({});

  // Tick every second for cooling countdowns
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Poll boolean env status for custom providers
  useEffect(() => {
    const vars = Array.from(new Set(pool.customProviders.map((p) => p.envVarName).filter(Boolean)));
    if (vars.length === 0) return;
    fetch(`/api/providers/env-status?vars=${encodeURIComponent(vars.join(','))}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { configured?: Record<string, boolean> } | null) => {
        if (data?.configured) setEnvStatus(data.configured);
      })
      .catch(() => {});
  }, [pool.customProviders]);

  const currentChain = pool.chains[activeChain] ?? [];
  const meta = CHAIN_META[activeChain];

  const availableOptions: Array<{
    optionKey: string;
    label: string;
    entry: Omit<PoolChainEntry, 'id'>;
  }> = [
    ...discoveredModels
      .filter((m) => (activeChain === 'videoAnalysis' ? m.supportsVideo : true))
      .map((m) => ({
        optionKey: `gemini::${m.id}`,
        label: `Gemini · ${m.id}${m.tier === 'pro' ? ' (Pro · tight free quota)' : ` (${m.tier})`}`,
        entry: {
          provider: 'gemini',
          providerKind: 'gemini' as const,
          model: m.id,
          label: m.displayName || m.id,
          tier: m.tier,
          knownTpm: m.estimatedTpm,
          knownRpd: m.estimatedRpd,
        },
      })),
    ...(meta.allowExternal
      ? pool.customProviders.map((p) => ({
          optionKey: `${p.id}::${p.modelName}`,
          label: `${p.name} · ${p.modelName} (OpenAI-compatible)`,
          entry: {
            provider: p.id,
            providerKind: 'openai_compatible' as const,
            model: p.modelName,
            label: `${p.name} (${p.modelName})`,
            tier: 'custom' as const,
            knownTpm: p.knownTpm,
            knownRpd: p.knownRpd,
          },
        }))
      : []),
  ];

  const handleMove = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= currentChain.length) return;
    const copy = [...currentChain];
    const [removed] = copy.splice(idx, 1);
    copy.splice(target, 0, removed);
    onUpdatePool({
      ...pool,
      chains: { ...pool.chains, [activeChain]: copy },
      updatedAt: Date.now(),
    });
  };

  const handleRemoveEntry = (entryId: string) => {
    onUpdatePool({
      ...pool,
      chains: {
        ...pool.chains,
        [activeChain]: currentChain.filter((e) => e.id !== entryId),
      },
      updatedAt: Date.now(),
    });
  };

  const handleAddEntry = () => {
    const choice = availableOptions.find((o) => o.optionKey === selectedAddKey);
    if (!choice) return;
    if (
      currentChain.some(
        (e) => e.provider === choice.entry.provider && e.model === choice.entry.model
      )
    ) {
      return;
    }
    const newEntry: PoolChainEntry = {
      ...choice.entry,
      id: `${activeChain}-${choice.entry.provider}-${choice.entry.model}-${Date.now()}`,
    };
    onUpdatePool({
      ...pool,
      chains: {
        ...pool.chains,
        [activeChain]: [...currentChain, newEntry],
      },
      updatedAt: Date.now(),
    });
    setSelectedAddKey('');
  };

  const handleUpdateEntryTpm = (entryId: string, nextTpm: number) => {
    onUpdatePool({
      ...pool,
      chains: {
        ...pool.chains,
        [activeChain]: currentChain.map((e) =>
          e.id === entryId ? { ...e, knownTpm: Math.max(1000, nextTpm || 1000) } : e
        ),
      },
      updatedAt: Date.now(),
    });
  };

  const handleReenableModel = (entry: PoolChainEntry) => {
    const key = quotaKey(entry.provider, entry.model);
    onUpdateQuotaMap({
      ...quotaMap,
      [key]: {
        ...(quotaMap[key] ??
          createInitialQuotaRecord(entry.provider, entry.providerKind, entry.model)),
        status: 'ready',
        untilMs: undefined,
        lastError: undefined,
        updatedAt: Date.now(),
      },
    });
  };

  const handleAddCustomProvider = (e: React.FormEvent) => {
    e.preventDefault();
    if (!provName.trim() || !provBaseUrl.trim() || !provModelName.trim() || !provEnvVar.trim()) {
      return;
    }
    const newProvider: OpenAICompatibleProvider = {
      id: `custom-${Date.now()}`,
      name: provName.trim(),
      baseUrl: provBaseUrl.trim().replace(/\/+$/, ''),
      modelName: provModelName.trim(),
      envVarName: provEnvVar.trim().toUpperCase(),
      knownTpm: Math.max(1000, provTpm || 12000),
      knownRpd: 500,
    };
    onUpdatePool({
      ...pool,
      customProviders: [...pool.customProviders, newProvider],
      updatedAt: Date.now(),
    });
    setProvName('');
    setProvModelName('');
    setShowAddProvider(false);
  };

  const handleRemoveCustomProvider = (provId: string) => {
    onUpdatePool({
      ...pool,
      customProviders: pool.customProviders.filter((p) => p.id !== provId),
      chains: {
        videoAnalysis: pool.chains.videoAnalysis,
        textAnalysis: pool.chains.textAnalysis.filter((e) => e.provider !== provId),
        chatRefine: pool.chains.chatRefine.filter((e) => e.provider !== provId),
      },
      updatedAt: Date.now(),
    });
  };

  const handleTestProvider = async (prov: OpenAICompatibleProvider) => {
    setTestResults((prev) => ({
      ...prev,
      [prov.id]: { loading: true, message: 'Sending tiny + Arabic prompt...' },
    }));
    try {
      const resp = await fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(prov),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setTestResults((prev) => ({
          ...prev,
          [prov.id]: {
            loading: false,
            ok: false,
            message: data?.error?.message || `Failed (${resp.status})`,
          },
        }));
        return;
      }
      setTestResults((prev) => ({
        ...prev,
        [prov.id]: {
          loading: false,
          ok: true,
          latencyMs: data.latencyMs,
          message: `OK (${data.latencyMs}ms): "${data.tinyReply}"`,
          arabicReply: data.arabicReply,
        },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [prov.id]: {
          loading: false,
          ok: false,
          message: err instanceof Error ? err.message : 'Connection failed',
        },
      }));
    }
  };

  const renderStatusChip = (entry: PoolChainEntry) => {
    const rec = quotaMap[quotaKey(entry.provider, entry.model)];
    let status = rec?.status ?? 'ready';
    if ((status === 'cooling' || status === 'exhausted') && rec?.untilMs && rec.untilMs <= nowMs) {
      status = 'ready';
    }

    if (status === 'ready') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-teal-500/35 bg-teal-500/10 text-[11px] font-mono text-teal-300 whitespace-nowrap">
          <span className="w-1.5 h-1.5 rounded-full bg-teal-400" />
          ready
        </span>
      );
    }
    if (status === 'cooling') {
      const sec = Math.max(1, Math.ceil(((rec?.untilMs ?? nowMs) - nowMs) / 1000));
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-500/40 bg-amber-500/15 text-[11px] font-mono text-amber-300 whitespace-nowrap">
          cooling · {sec}s
        </span>
      );
    }
    if (status === 'exhausted') {
      const resetTxt = rec?.untilMs ? formatPacificResetTime(rec.untilMs) : '00:00 PT';
      return (
        <span
          title={rec?.lastError}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-500/40 bg-red-500/15 text-[11px] font-mono text-red-300 whitespace-nowrap"
        >
          exhausted until {resetTxt}
        </span>
      );
    }
    return (
      <span
        title={rec?.lastError}
        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border border-slate-600 bg-slate-800/70 text-[11px] font-mono text-slate-300 whitespace-nowrap"
      >
        disabled (404)
        <button
          type="button"
          onClick={() => handleReenableModel(entry)}
          className="text-amber-300 hover:underline cursor-pointer"
        >
          reset
        </button>
      </span>
    );
  };

  return (
    <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap border-b border-white/10 pb-3">
        <div>
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-amber-400" />
            <h2 className="text-base font-semibold text-slate-100">
              Model Pool &amp; Automatic Failover (Free Tiers)
            </h2>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Discovers models dynamically from Gemini API ({discoveredModels.length} generateContent model(s)). Defaults to Flash primary + Flash-Lite fallback; Pro excluded by default.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRefreshModels}
            disabled={discoveryLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#0B0D11] border border-white/10 text-slate-200 hover:border-teal-500/40 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${discoveryLoading ? 'animate-spin' : ''}`} />
            {discoveryLoading ? 'Discovering...' : 'Discover Models'}
          </button>
          <button
            type="button"
            onClick={onResetDefaults}
            disabled={discoveredModels.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#0B0D11] border border-white/10 text-slate-300 hover:border-amber-500/40 disabled:opacity-40 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Suggest Defaults
          </button>
        </div>
      </div>

      {(!hasGeminiKey || discoveryError) && (
        <div className="flex items-start gap-2.5 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3.5 py-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
          <div>
            {discoveryError ||
              'GEMINI_API_KEY is not active on the Express server. Configure it in AI Studio Secrets so models can be discovered and called.'}
          </div>
        </div>
      )}

      {/* Task Chain Tabs */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-1 bg-[#0B0D11] p-1 rounded-lg border border-white/10">
            {(['videoAnalysis', 'textAnalysis', 'chatRefine'] as const).map((chainName) => (
              <button
                key={chainName}
                type="button"
                onClick={() => {
                  setActiveChain(chainName);
                  setSelectedAddKey('');
                }}
                className={`px-3 py-1.5 rounded-md text-xs font-mono transition-colors cursor-pointer ${
                  activeChain === chainName
                    ? 'bg-[#1A1E28] text-amber-400 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {chainName} ({pool.chains[chainName]?.length ?? 0})
              </button>
            ))}
          </div>
          <span className="text-xs text-slate-400">{meta.subtitle}</span>
        </div>

        {/* Ordered Priority List */}
        <div className="bg-[#0B0D11] border border-white/10 rounded-lg divide-y divide-white/10">
          {currentChain.length === 0 ? (
            <div className="p-4 text-xs text-slate-400 text-center">
              No models in {activeChain}. Add a discovered Gemini model or click &ldquo;Suggest Defaults&rdquo;.
            </div>
          ) : (
            currentChain.map((entry, idx) => (
              <div
                key={entry.id}
                className="px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className="text-xs font-mono text-slate-500 w-5 shrink-0">
                    #{idx + 1}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono font-semibold text-slate-100">
                        {entry.model}
                      </span>
                      <span className="text-[11px] font-mono text-slate-400">
                        [{entry.providerKind === 'gemini' ? 'Gemini' : entry.label}]
                      </span>
                      {idx === 0 ? (
                        <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-teal-500/15 text-teal-300 border border-teal-500/30">
                          primary
                        </span>
                      ) : (
                        <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-white/10">
                          fallback
                        </span>
                      )}
                      {entry.tier === 'pro' && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                          Pro tier warning
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2.5 flex-wrap">
                  <label className="flex items-center gap-1.5 text-[11px] text-slate-400 font-mono">
                    <span>TPM</span>
                    <input
                      type="number"
                      min={1000}
                      step={5000}
                      value={entry.knownTpm}
                      onChange={(e) => handleUpdateEntryTpm(entry.id, Number(e.target.value))}
                      className="w-24 px-2 py-0.5 rounded bg-[#13161D] border border-white/10 text-xs font-mono text-slate-200"
                    />
                  </label>

                  {renderStatusChip(entry)}

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      title="Move up"
                      disabled={idx === 0}
                      onClick={() => handleMove(idx, -1)}
                      className="p-1 rounded border border-white/10 text-slate-300 hover:bg-white/5 disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      title="Move down"
                      disabled={idx === currentChain.length - 1}
                      onClick={() => handleMove(idx, 1)}
                      className="p-1 rounded border border-white/10 text-slate-300 hover:bg-white/5 disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowDown className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      title="Remove from chain"
                      onClick={() => handleRemoveEntry(entry.id)}
                      className="p-1 rounded border border-white/10 text-red-300 hover:bg-red-500/15 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Add Model to Current Chain */}
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={selectedAddKey}
            onChange={(e) => setSelectedAddKey(e.target.value)}
            className="flex-1 min-w-[240px] px-3 py-1.5 rounded-lg bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100 focus:outline-none focus:border-amber-500"
          >
            <option value="">
              Add discovered model to {activeChain}...
            </option>
            {availableOptions.map((opt) => (
              <option key={opt.optionKey} value={opt.optionKey}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!selectedAddKey}
            onClick={handleAddEntry}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Add to Chain
          </button>
        </div>
      </div>

      {/* Optional OpenAI-Compatible Text Providers */}
      <div className="pt-4 border-t border-white/10 space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              Optional OpenAI-Compatible Providers (Text Chains Only)
            </h3>
            <p className="text-xs text-slate-400">
              API keys remain strictly in server environment variables (never in browser storage).
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowAddProvider((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#0B0D11] border border-white/15 text-teal-300 hover:border-teal-400/50 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {showAddProvider ? 'Close Form' : 'Add Custom Provider'}
          </button>
        </div>

        <div className="flex items-start gap-2 text-xs text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            Privacy warning: Free external OpenAI-compatible providers (and free-tier Gemini) may log or use prompts and transcripts for model training.
          </span>
        </div>

        {showAddProvider && (
          <form
            onSubmit={handleAddCustomProvider}
            className="bg-[#0B0D11] border border-white/10 rounded-lg p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3"
          >
            <label className="block">
              <span className="block text-[11px] text-slate-400 mb-1">Provider Name</span>
              <input
                type="text"
                required
                placeholder="e.g. Groq Free"
                value={provName}
                onChange={(e) => setProvName(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-xs text-slate-100"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] text-slate-400 mb-1">Base URL (HTTPS)</span>
              <input
                type="url"
                required
                placeholder="https://api.groq.com/openai/v1"
                value={provBaseUrl}
                onChange={(e) => setProvBaseUrl(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-xs font-mono text-slate-100"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] text-slate-400 mb-1">Model Name</span>
              <input
                type="text"
                required
                placeholder="llama-3.3-70b-versatile"
                value={provModelName}
                onChange={(e) => setProvModelName(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-xs font-mono text-slate-100"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] text-slate-400 mb-1">Server Env Var Name</span>
              <input
                type="text"
                required
                placeholder="GROQ_API_KEY"
                value={provEnvVar}
                onChange={(e) => setProvEnvVar(e.target.value.toUpperCase())}
                className="w-full px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-xs font-mono text-slate-100"
              />
            </label>
            <div className="flex items-end gap-2">
              <label className="flex-1 block">
                <span className="block text-[11px] text-slate-400 mb-1">Known TPM</span>
                <input
                  type="number"
                  min={1000}
                  value={provTpm}
                  onChange={(e) => setProvTpm(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-xs font-mono text-slate-100"
                />
              </label>
              <button
                type="submit"
                className="px-3 py-1.5 rounded text-xs font-semibold bg-teal-500 text-slate-950 hover:bg-teal-400 cursor-pointer whitespace-nowrap"
              >
                Save
              </button>
            </div>
          </form>
        )}

        {pool.customProviders.length > 0 && (
          <div className="space-y-2">
            {pool.customProviders.map((prov) => {
              const test = testResults[prov.id];
              const isConfigured = envStatus[prov.envVarName];
              return (
                <div
                  key={prov.id}
                  className="bg-[#0B0D11] border border-white/10 rounded-lg px-3.5 py-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2.5 flex-wrap text-xs">
                      <span className="font-semibold text-slate-100">{prov.name}</span>
                      <span className="font-mono text-teal-300">{prov.modelName}</span>
                      <span className="font-mono text-slate-500">{prov.baseUrl}</span>
                      <span
                        className={`px-2 py-0.5 rounded border text-[11px] font-mono ${
                          isConfigured
                            ? 'border-teal-500/35 bg-teal-500/10 text-teal-300'
                            : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                        }`}
                      >
                        env:{prov.envVarName} {isConfigured ? '✓ set' : 'missing'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={test?.loading}
                        onClick={() => handleTestProvider(prov)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium bg-[#13161D] border border-white/15 text-slate-200 hover:border-teal-400/50 cursor-pointer"
                      >
                        <FlaskConical className="w-3 h-3 text-teal-400" />
                        {test?.loading ? 'Testing...' : 'Test connection'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemoveCustomProvider(prov.id)}
                        className="p-1 rounded border border-white/10 text-red-300 hover:bg-red-500/15 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  {test && (
                    <div
                      className={`text-xs rounded px-2.5 py-1.5 border ${
                        test.ok
                          ? 'border-teal-500/30 bg-teal-500/10 text-teal-200'
                          : 'border-red-500/30 bg-red-500/10 text-red-200'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-mono">
                        {test.ok && <CheckCircle2 className="w-3.5 h-3.5 text-teal-400 shrink-0" />}
                        <span>{test.message}</span>
                      </div>
                      {test.arabicReply && (
                        <div dir="rtl" className="mt-1 text-slate-100">
                          Arabic check: {test.arabicReply}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Failover & Quota Event Log */}
      <div className="pt-4 border-t border-white/10 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-200">
            Failover &amp; Quota Event Log ({events.length})
          </span>
          {events.length > 0 && (
            <button
              type="button"
              onClick={onClearEvents}
              className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              Clear log
            </button>
          )}
        </div>
        <div className="bg-[#0B0D11] border border-white/10 rounded-lg max-h-40 overflow-y-auto divide-y divide-white/5">
          {events.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-slate-500 font-mono">
              No failover or quota events yet.
            </div>
          ) : (
            events.map((ev) => (
              <div
                key={ev.id}
                className={`px-3 py-1.5 text-[11px] font-mono flex items-start gap-2 ${
                  ev.level === 'error'
                    ? 'text-red-300'
                    : ev.level === 'warn'
                      ? 'text-amber-300'
                      : ev.level === 'success'
                        ? 'text-teal-300'
                        : 'text-slate-300'
                }`}
              >
                <span className="text-slate-500 shrink-0">
                  {new Date(ev.timestamp).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </span>
                <span className="break-words">{ev.message}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
