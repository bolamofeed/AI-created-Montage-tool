import React from 'react';
import { ExternalLink, Gauge } from 'lucide-react';
import type { AnalysisInputMode, ModelPoolConfig, QuotaRecord } from '../types/modelPool.ts';
import { buildAnalysisChunks } from '../utils/analysisPipeline.ts';
import { quotaKey, refreshQuotaMap } from '../utils/quotaTracker.ts';

interface BudgetEstimatorCardProps {
  videoDuration: number;
  analysisMode: AnalysisInputMode;
  pool: ModelPoolConfig;
  quotaMap: Record<string, QuotaRecord>;
}

export const BudgetEstimatorCard: React.FC<BudgetEstimatorCardProps> = ({
  videoDuration,
  analysisMode,
  pool,
  quotaMap,
}) => {
  const chunks = buildAnalysisChunks(videoDuration, analysisMode);
  const estimatedRequests = chunks.length;
  const activeChain =
    pool.chains[analysisMode === 'video' ? 'videoAnalysis' : 'textAnalysis'] ?? [];
  const refreshed = refreshQuotaMap(quotaMap, Date.now());

  return (
    <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Gauge className="w-4 h-4 text-teal-400" />
          <span>Request Budget Estimator</span>
        </div>
        <a
          href="https://aistudio.google.com/rate-limit"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-xs text-teal-300 hover:text-teal-200 underline"
        >
          AI Studio Rate Limits
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>

      <div className="bg-[#0B0D11] border border-white/10 rounded-lg px-3.5 py-2.5 flex items-center justify-between text-xs">
        <span className="text-slate-300">
          Estimated requests needed ({analysisMode === 'video' ? '600s chunks' : '1800s text windows'}):
        </span>
        <span className="font-mono font-semibold text-amber-400">
          {estimatedRequests} req (+ free countTokens)
        </span>
      </div>

      <div className="border border-white/10 rounded-lg overflow-hidden bg-[#0B0D11]">
        <table className="w-full text-left text-xs">
          <thead className="bg-[#1A1E28] text-slate-400 font-mono text-[11px]">
            <tr>
              <th className="px-3 py-1.5">Model</th>
              <th className="px-3 py-1.5 text-right">Used Today</th>
              <th className="px-3 py-1.5 text-right">Est. Needed</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5 font-mono">
            {activeChain.length === 0 ? (
              <tr>
                <td colSpan={3} className="px-3 py-2 text-slate-500 text-center">
                  No models in active chain
                </td>
              </tr>
            ) : (
              activeChain.map((entry, idx) => {
                const rec = refreshed[quotaKey(entry.provider, entry.model)];
                const used = rec?.requestsToday ?? 0;
                return (
                  <tr key={entry.id}>
                    <td className="px-3 py-1.5 text-slate-200 truncate max-w-[170px]">
                      {entry.model}
                    </td>
                    <td className="px-3 py-1.5 text-right text-slate-300">
                      {used} / ~{entry.knownRpd}
                    </td>
                    <td className="px-3 py-1.5 text-right text-amber-300">
                      {idx === 0 ? estimatedRequests : 'fallback'}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <p className="text-[11px] text-slate-400 leading-relaxed">
        Counts are tracked locally per day (Pacific Time reset). Actual rate limits and daily quotas come from Google AI Studio and may change.
      </p>
    </div>
  );
};
