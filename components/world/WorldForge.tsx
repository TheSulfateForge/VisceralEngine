import React, { useEffect, useState } from 'react';
import type { WorldSeed, WorldSeedId } from '../../types';
import { useGeminiService } from '../../hooks/useGeminiService';
import { useToast } from '../providers/ToastProvider';
import { WorldService, type ExtractionReport } from '../../services/worldService';

interface WorldForgeProps {
  show: boolean;
  onClose: () => void;
  onSave: (seed: Omit<WorldSeed, 'id' | 'timestamp' | 'lastModified'>) => Promise<void>;
  existingSeed?: WorldSeed;
}

export const WorldForge: React.FC<WorldForgeProps> = ({ show, onClose, onSave, existingSeed }) => {
  const { getService } = useGeminiService();
  const { showToast } = useToast();

  const [worldName, setWorldName] = useState(existingSeed?.name || '');
  const [worldDescription, setWorldDescription] = useState(existingSeed?.description || '');
  const [additionalNotes, setAdditionalNotes] = useState('');
  const [isDecomposing, setIsDecomposing] = useState(false);
  const [decomposed, setDecomposed] = useState<WorldSeed | null>(null);
  const [report, setReport] = useState<ExtractionReport | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const resetTo = (seed: WorldSeed | undefined) => {
    setWorldName(seed?.name || '');
    setWorldDescription(seed?.description || '');
    setAdditionalNotes('');
    setDecomposed(null);
    setReport(null);
    setLastError(null);
  };

  // v1.66: this component stays mounted while hidden, so its state must follow
  // the seed being expanded. Without this, Expand opened a blank form, and
  // saving from it wiped the seed's name and description.
  useEffect(() => {
    resetTo(existingSeed);
  }, [existingSeed?.id]);

  const isExpanding = !!existingSeed && !!additionalNotes.trim();

  const handleDecompose = async () => {
    if (!worldDescription.trim()) {
      showToast('Enter a world description to decompose.', 'error');
      return;
    }

    setIsDecomposing(true);
    setLastError(null);
    setReport(null);
    setProgress(null);
    try {
      const geminiService = await getService();
      if (!geminiService) {
        showToast('Gemini service not available.', 'error');
        setIsDecomposing(false);
        return;
      }

      const service = new WorldService(geminiService);
      const onProgress = (done: number, total: number) => setProgress({ done, total });
      const result = existingSeed && isExpanding
        ? await service.expandWorld(
            {
              locations: existingSeed.locations,
              factions: existingSeed.factions,
              lore: existingSeed.lore,
              npcs: existingSeed.npcs,
              rules: existingSeed.rules,
              tags: existingSeed.tags,
            },
            additionalNotes,
            { onProgress }
          )
        : await service.decomposeWorld(worldDescription, { onProgress });

      const seed: WorldSeed = {
        id: existingSeed?.id || '' as WorldSeedId,
        name: worldName || 'Unnamed World',
        description: worldDescription,
        timestamp: existingSeed?.timestamp || new Date().toISOString(),
        lastModified: new Date().toISOString(),
        locations: result.locations,
        factions: result.factions,
        lore: result.lore,
        npcs: result.npcs,
        rules: result.rules,
        tags: result.tags,
      };

      setDecomposed(seed);
      setReport(result.report);
      const { missing, warnings } = result.report;
      if (missing.length > 0) {
        showToast(`Finished, but ${missing.length} ${missing.length === 1 ? 'entry is' : 'entries are'} missing. See the list before saving.`, 'error');
      } else if (warnings.length > 0) {
        showToast('Finished with warnings. See the list before saving.', 'info');
      } else {
        showToast(isExpanding ? 'World expanded successfully!' : 'World decomposed successfully!', 'success');
      }
    } catch (e) {
      console.error('[WorldForge] Decomposition failed:', e);
      const message = e instanceof Error ? e.message : String(e);
      setLastError(message);
      showToast(`World ${isExpanding ? 'expansion' : 'decomposition'} failed: ${message}`, 'error');
    } finally {
      setIsDecomposing(false);
      setProgress(null);
    }
  };

  const handleSave = async () => {
    if (!decomposed) {
      showToast('Decompose the world first.', 'error');
      return;
    }

    try {
      await onSave({
        name: decomposed.name,
        description: decomposed.description,
        locations: decomposed.locations,
        factions: decomposed.factions,
        lore: decomposed.lore,
        npcs: decomposed.npcs,
        rules: decomposed.rules,
        tags: decomposed.tags,
      });
      resetTo(undefined);
      onClose();
    } catch (e) {
      console.error('[WorldForge] Save failed:', e);
      showToast('Failed to save world seed.', 'error');
    }
  };

  if (!show) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
      <div className="bg-[#0a0a0a] border border-gray-800 max-w-4xl w-full max-h-[90vh] overflow-y-auto p-8 space-y-6">
        {/* Header */}
        <div className="flex justify-between items-center border-b border-gray-800 pb-4">
          <h2 className="text-2xl font-bold text-white uppercase tracking-wider">
            {existingSeed ? 'Expand World' : 'World Forge'}
          </h2>
          <button
            onClick={onClose}
            className="text-gray-500 hover:text-white text-2xl"
          >
            ×
          </button>
        </div>

        {/* Input Section */}
        {!decomposed && (
          <div className="space-y-6">
            {/* World Name */}
            <div>
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest block mb-2">
                World Name
              </label>
              <input
                type="text"
                value={worldName}
                onChange={e => setWorldName(e.target.value)}
                placeholder="e.g. The Shattered Kingdoms, Neon Undercity"
                className="w-full bg-black border border-gray-700 text-white px-4 py-2 text-sm focus:border-red-900 focus:outline-none"
              />
            </div>

            {/* World Description */}
            <div>
              <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest block mb-2">
                World Description
              </label>
              <textarea
                value={worldDescription}
                onChange={e => setWorldDescription(e.target.value)}
                placeholder="Describe your world: geography, factions, culture, magic system, key locations, NPCs, etc. Be as detailed as possible."
                className="w-full h-48 bg-black border border-gray-700 text-white px-4 py-2 text-sm font-light leading-relaxed resize-none focus:border-red-900 focus:outline-none"
              />
            </div>

            {/* Expansion Section (if editing) */}
            {existingSeed && (
              <div>
                <label className="text-[10px] font-bold text-gray-400 uppercase tracking-widest block mb-2">
                  Additional Notes (Optional)
                </label>
                <textarea
                  value={additionalNotes}
                  onChange={e => setAdditionalNotes(e.target.value)}
                  placeholder="Add new locations, NPCs, factions, or plot hooks to expand the world."
                  className="w-full h-24 bg-black border border-gray-700 text-white px-4 py-2 text-sm font-light leading-relaxed resize-none focus:border-red-900 focus:outline-none"
                />
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex gap-4 justify-center pt-4">
              <button
                onClick={handleDecompose}
                disabled={isDecomposing || !worldDescription.trim()}
                className={`px-8 py-3 text-xs font-bold uppercase tracking-widest transition-all ${
                  isDecomposing || !worldDescription.trim()
                    ? 'bg-gray-900 text-gray-600 cursor-not-allowed'
                    : 'bg-red-900/20 border border-red-800 text-red-400 hover:bg-red-900 hover:text-white'
                }`}
              >
                {isDecomposing
                  ? `${isExpanding ? 'Expanding' : 'Decomposing'} World...${progress ? ` ${progress.done}/${progress.total}` : ''}`
                  : isExpanding ? 'Expand World' : existingSeed ? 'Re-decompose World' : 'Decompose World'}
              </button>
              <button
                onClick={onClose}
                className="px-8 py-3 text-xs font-bold uppercase tracking-widest bg-gray-900 border border-gray-700 text-gray-400 hover:text-white transition-all"
              >
                Cancel
              </button>
            </div>
            {lastError && (
              <p className="text-red-400 text-xs text-center break-words">Last attempt failed: {lastError}</p>
            )}
          </div>
        )}

        {/* Preview Section */}
        {decomposed && (
          <div className="space-y-6">
            <div className="border-b border-gray-800 pb-4">
              <h3 className="text-lg font-bold text-white mb-4">World Preview</h3>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
                <div className="bg-gray-900/30 p-3 rounded">
                  <span className="text-gray-500 text-[10px] uppercase">Locations</span>
                  <p className="text-white font-bold text-lg">{decomposed.locations.length}</p>
                </div>
                <div className="bg-gray-900/30 p-3 rounded">
                  <span className="text-gray-500 text-[10px] uppercase">Factions</span>
                  <p className="text-white font-bold text-lg">{decomposed.factions.length}</p>
                </div>
                <div className="bg-gray-900/30 p-3 rounded">
                  <span className="text-gray-500 text-[10px] uppercase">NPCs</span>
                  <p className="text-white font-bold text-lg">{decomposed.npcs.length}</p>
                </div>
                <div className="bg-gray-900/30 p-3 rounded">
                  <span className="text-gray-500 text-[10px] uppercase">Lore Entries</span>
                  <p className="text-white font-bold text-lg">{decomposed.lore.length}</p>
                </div>
                <div className="bg-gray-900/30 p-3 rounded">
                  <span className="text-gray-500 text-[10px] uppercase">Rules</span>
                  <p className="text-white font-bold text-lg">{decomposed.rules.length}</p>
                </div>
                <div className="bg-gray-900/30 p-3 rounded">
                  <span className="text-gray-500 text-[10px] uppercase">Tags</span>
                  <p className="text-white font-bold text-lg">{decomposed.tags.length}</p>
                </div>
              </div>
            </div>

            {/* v1.66: what the extraction could not deliver */}
            {report && (report.missing.length > 0 || report.warnings.length > 0) && (
              <div className="border border-amber-700/60 bg-amber-900/10 p-4 space-y-3 text-xs text-amber-200">
                {report.missing.length > 0 && (
                  <div>
                    <h4 className="font-bold mb-2">Missing entries ({report.missing.length})</h4>
                    <ul className="space-y-1 max-h-48 overflow-y-auto">
                      {report.missing.map((m, i) => (
                        <li key={i}>{m.name} ({m.kind === 'npc' ? 'NPC' : m.kind}): {m.reason}</li>
                      ))}
                    </ul>
                    <p className="mt-2 text-gray-400">
                      To add them, save this seed, select it, choose Expand, and paste those sections into Additional Notes.
                    </p>
                  </div>
                )}
                {report.warnings.map((w, i) => <p key={i}>{w}</p>)}
              </div>
            )}

            {/* Quick Preview of Content */}
            <div className="space-y-4 text-xs text-gray-400">
              {decomposed.tags.length > 0 && (
                <div>
                  <h4 className="text-gray-300 font-bold mb-2">Tags</h4>
                  <div className="flex flex-wrap gap-2">
                    {decomposed.tags.slice(0, 8).map((tag, i) => (
                      <span key={i} className="bg-red-900/20 text-red-400 px-2 py-1 rounded text-[9px]">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {decomposed.locations.length > 0 && (
                <div>
                  <h4 className="text-gray-300 font-bold mb-2">Sample Locations</h4>
                  <p>{decomposed.locations.slice(0, 3).map(l => l.name).join(', ')}{decomposed.locations.length > 3 ? '...' : ''}</p>
                </div>
              )}
            </div>

            {/* Save/Back Buttons */}
            <div className="flex gap-4 justify-center pt-4 border-t border-gray-800">
              <button
                onClick={handleSave}
                className="px-8 py-3 text-xs font-bold uppercase tracking-widest bg-red-900 text-white hover:bg-red-800 transition-all"
              >
                Save World Seed
              </button>
              <button
                onClick={() => setDecomposed(null)}
                className="px-8 py-3 text-xs font-bold uppercase tracking-widest bg-gray-900 border border-gray-700 text-gray-400 hover:text-white transition-all"
              >
                Back to Edit
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
