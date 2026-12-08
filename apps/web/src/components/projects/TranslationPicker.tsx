'use client';

import { useId } from 'react';
import type { TranslationOption } from '@/lib/content';
import { cn } from '@/lib/utils';

/**
 * Accessible radio group of full-verse translations for one language.
 * Options the account may not read (restricted source, rights not confirmed) are shown disabled.
 */
export function TranslationPicker({
  options,
  value,
  onChange,
  disabled,
  legend = 'Traduction',
}: {
  options: TranslationOption[];
  value: string | null;
  onChange: (key: string) => void;
  disabled?: boolean;
  legend?: string;
}) {
  const name = useId();
  return (
    <fieldset className="space-y-2" disabled={disabled} aria-describedby={`${name}-help`}>
      <legend className="mb-1 text-sm text-lunar-white">{legend}</legend>
      {options.map((o) => {
        const id = `${name}-${o.key}`;
        const checked = value === o.key;
        return (
          <label
            key={o.key}
            htmlFor={id}
            className={cn(
              'flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors focus-within:ring-2 focus-within:ring-ultraviolet',
              checked ? 'border-ultraviolet bg-void-canvas' : 'border-hairline hover:bg-void-canvas/50',
              !o.usable && 'cursor-not-allowed opacity-60 hover:bg-transparent',
            )}
          >
            <input
              id={id}
              type="radio"
              name={name}
              value={o.key}
              checked={checked}
              disabled={!o.usable}
              onChange={() => onChange(o.key)}
              className="mt-1 size-4 accent-[var(--color-ultraviolet,#7c5cff)]"
              aria-describedby={`${id}-desc`}
            />
            <span className="min-w-0">
              <span className="block text-lunar-white">
                {o.translator ?? o.name}
                {o.title && <span className="text-steel"> — <i>{o.title}</i></span>}
              </span>
              <span id={`${id}-desc`} className="block text-xs text-steel">
                {[o.publisher, o.edition].filter(Boolean).join(' · ')}
                {o.isDefault && ' · par défaut'}
                {o.availability === 'restricted' && (o.usable ? ' · accès test restreint (droits non confirmés)' : ' · indisponible : droits de diffusion non confirmés')}
              </span>
            </span>
          </label>
        );
      })}
      <p id={`${name}-help`} className="text-xs text-steel">
        Seul le texte de la traduction change ; l’arabe, les scènes, le minutage et les styles sont conservés.
      </p>
    </fieldset>
  );
}
