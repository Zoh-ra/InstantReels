'use client';

import { useState, useTransition, type Dispatch } from 'react';
import { Loader2 } from 'lucide-react';
import { withTranslationSource, type RenderDocument } from '@instantreels/core';
import { switchTranslation } from '@/app/actions/projects';
import { TranslationPicker } from '@/components/projects/TranslationPicker';
import type { TranslationOption } from '@/lib/content';
import { Section } from './controls';
import type { EditorAction } from './editor-state';
import type { LayoutIssue } from './LayoutAudit';

/**
 * Translator choice for a full-verse project. Switching fetches the other source's verbatim texts and
 * replaces only the translation of each verse; the layout audit then reports any overflow — the text
 * is never shortened and no setting is reset.
 */
export function TranslationSection({ doc, dispatch, options, layoutIssues }: { doc: RenderDocument; dispatch: Dispatch<EditorAction>; options: TranslationOption[]; layoutIssues: LayoutIssue[] }) {
  const current = doc.translationSourceKey ?? options.find((o) => o.isDefault)?.key ?? null;
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [switched, setSwitched] = useState(false);
  // the chosen option is shown checked immediately; reverted if the server refuses
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  function choose(key: string) {
    if (key === current) return;
    setError(null);
    setPendingKey(key);
    start(async () => {
      const r = await switchTranslation(doc, key);
      setPendingKey(null);
      if (!r.ok) {
        setError(r.error);
        return;
      }
      try {
        // same check the reducer runs: every verse must have a text (no fallback between translators)
        withTranslationSource(doc, r.data.key, new Map(Object.entries(r.data.translations).map(([v, t]) => [Number(v), t])));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Traduction incomplète');
        return;
      }
      dispatch({ type: 'translationSource', key: r.data.key, translations: r.data.translations });
      setSwitched(true);
    });
  }

  const active = options.find((o) => o.key === current);
  return (
    <Section eyebrow="Traduction" title={active ? (active.translator ?? active.name) : 'Traduction'}>
      <TranslationPicker legend="Traducteur" options={options} value={pendingKey ?? current} onChange={choose} disabled={pending} />
      <div aria-live="polite" className="text-sm">
        {pending && (
          <p className="flex items-center gap-2 text-steel">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Chargement de la traduction…
          </p>
        )}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {!pending && !error && switched && (layoutIssues.length > 0
          ? <p className="text-amber">Traduction changée. {layoutIssues.length} scène(s) ne tiennent plus : ajustez la taille du texte ou le découpage (onglet Export pour le détail).</p>
          : <p className="text-aurora-mint">Traduction changée ; toutes les scènes tiennent dans le cadre.</p>)}
      </div>
    </Section>
  );
}
