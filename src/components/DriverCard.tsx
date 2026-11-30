import React, { useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, MapPin, Share2, X } from 'lucide-react';
import type { TripBundle, TripPlan } from '../types';

export type DriverCardLanguage =
  | 'English'
  | 'German'
  | 'French'
  | 'Italian'
  | 'Spanish';

export const DRIVER_CARD_LANGUAGES: readonly DriverCardLanguage[] = [
  'English',
  'German',
  'French',
  'Italian',
  'Spanish',
] as const;

const DRIVER_CARD_PHRASES: Record<
  DriverCardLanguage,
  { pleaseTakeMeTo: string; fromPrefix: string }
> = {
  English: {
    pleaseTakeMeTo: 'Please take me to:',
    fromPrefix: 'From:',
  },
  German: {
    pleaseTakeMeTo: 'Bitte bringen Sie mich zu:',
    fromPrefix: 'Von:',
  },
  French: {
    pleaseTakeMeTo: 'Veuillez m’emmener à :',
    fromPrefix: 'De :',
  },
  Italian: {
    pleaseTakeMeTo: 'Per favore, mi porti a:',
    fromPrefix: 'Da:',
  },
  Spanish: {
    pleaseTakeMeTo: 'Por favor, lléveme a:',
    fromPrefix: 'Desde:',
  },
};

export function getDefaultDriverLanguage(plan: TripPlan): DriverCardLanguage {
  const country = (plan.airport.country ?? '').trim().toLowerCase();
  const airportText = `${plan.airport.name ?? ''} ${plan.airport.iata ?? ''}`.toLowerCase();
  const addressText = (plan.hotel.address ?? '').toLowerCase();
  const combined = `${country} ${airportText} ${addressText}`;

  if (
    country.includes('switzerland') ||
    country.includes('germany') ||
    country.includes('austria') ||
    country.includes('schweiz') ||
    country.includes('deutschland') ||
    /\b(zrh|zurich|zürich|gva|bsl|fra|muc|ber|vie)\b/.test(combined)
  ) {
    if (/\b(gva|geneva|genève|lausanne)\b/.test(combined)) {
      return 'French';
    }
    return 'German';
  }
  if (
    country.includes('france') ||
    country.includes('belgium') ||
    country.includes('monaco') ||
    /\b(cdg|ory|nce|lys|mrs|bru|paris)\b/.test(combined)
  ) {
    return 'French';
  }
  if (
    country.includes('italy') ||
    country.includes('italia') ||
    /\b(fco|mxp|lin|vce|nap|bgy|rome|milan)\b/.test(combined)
  ) {
    return 'Italian';
  }
  if (
    country.includes('spain') ||
    country.includes('españa') ||
    country.includes('mexico') ||
    country.includes('argentina') ||
    country.includes('colombia') ||
    country.includes('chile') ||
    country.includes('peru') ||
    /\b(mad|bcn|agp|pmi|alc|mex|madrid|barcelona)\b/.test(combined)
  ) {
    return 'Spanish';
  }
  return 'English';
}

export function buildDriverCardFields(
  plan: TripPlan,
  bundle?: TripBundle | null
): {
  stayName: string;
  stayAddress: string;
  fullStayAddress: string;
  airportDisplay: string;
} {
  const stayName = (plan.hotel.name ?? bundle?.accommodation?.name ?? '').trim();
  const stayAddress = (plan.hotel.address ?? bundle?.accommodation?.address ?? '').trim();

  const nameIncludesAddress =
    Boolean(stayName) &&
    Boolean(stayAddress) &&
    stayName.toLowerCase().includes(stayAddress.toLowerCase());
  const addressIncludesName =
    Boolean(stayName) &&
    Boolean(stayAddress) &&
    stayAddress.toLowerCase().includes(stayName.toLowerCase());

  const fullStayAddress =
    stayName && stayAddress
      ? nameIncludesAddress
        ? stayName
        : addressIncludesName
          ? stayAddress
          : `${stayName}, ${stayAddress}`
      : stayAddress || stayName || 'Destination address';

  const airportNameRaw = (plan.airport.name ?? '').trim();
  const airportIataRaw = (plan.airport.iata ?? '').trim();
  const airportDisplay = airportNameRaw
    ? airportIataRaw && !airportNameRaw.includes(`(${airportIataRaw})`)
      ? `${airportNameRaw} (${airportIataRaw})`
      : airportNameRaw
    : airportIataRaw || 'Airport';

  return {
    stayName,
    stayAddress,
    fullStayAddress,
    airportDisplay,
  };
}

export function formatDriverCardText(
  language: DriverCardLanguage,
  fullStayAddress: string,
  airportDisplay: string
): string {
  const phrases = DRIVER_CARD_PHRASES[language];
  return [
    phrases.pleaseTakeMeTo,
    fullStayAddress,
    `${phrases.fromPrefix} ${airportDisplay}`,
  ].join('\n');
}

interface DriverCardProps {
  plan: TripPlan;
  bundle?: TripBundle | null;
  onClose: () => void;
}

export const DriverCard: React.FC<DriverCardProps> = ({ plan, bundle, onClose }) => {
  const [driverLanguage, setDriverLanguage] = useState<DriverCardLanguage>(() =>
    getDefaultDriverLanguage(plan)
  );
  const [copied, setCopied] = useState(false);

  const { stayName, stayAddress, fullStayAddress, airportDisplay } = useMemo(
    () => buildDriverCardFields(plan, bundle),
    [plan, bundle]
  );

  const phrases = DRIVER_CARD_PHRASES[driverLanguage];
  const cardText = formatDriverCardText(driverLanguage, fullStayAddress, airportDisplay);
  const whatsappHref = `https://wa.me/?text=${encodeURIComponent(cardText)}`;
  const mapsHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    fullStayAddress
  )}`;

  const showDifferentNameAndAddress =
    Boolean(stayName) &&
    Boolean(stayAddress) &&
    !stayName.toLowerCase().includes(stayAddress.toLowerCase()) &&
    !stayAddress.toLowerCase().includes(stayName.toLowerCase());

  const copyCardText = async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cardText);
      } else if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea');
        ta.value = cardText;
        ta.setAttribute('readonly', 'true');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleShare = async () => {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ text: cardText });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
      }
    }
    await copyCardText();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/50 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="driver-card-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-[480px] flex-col overflow-hidden rounded-t-3xl border border-slate-200 bg-white shadow-xl sm:rounded-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <h2 id="driver-card-title" className="text-base font-bold text-slate-900">
            Driver card
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Language selector */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="driver-language-select"
              className="text-xs font-semibold text-slate-700"
            >
              Driver&apos;s language
            </label>
            <select
              id="driver-language-select"
              value={driverLanguage}
              onChange={(e) => setDriverLanguage(e.target.value as DriverCardLanguage)}
              className="min-h-[44px] rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-900 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
            >
              {DRIVER_CARD_LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
          </div>

          {/* High-contrast white driver card */}
          <div className="space-y-4 rounded-2xl border-2 border-slate-900 bg-white p-5 text-slate-950">
            <p className="text-base font-bold text-slate-700">
              {phrases.pleaseTakeMeTo}
            </p>

            {showDifferentNameAndAddress ? (
              <div className="space-y-1.5">
                <p className="text-2xl font-extrabold leading-tight text-slate-950 break-words sm:text-3xl">
                  {stayName}
                </p>
                <p className="text-xl font-bold leading-snug text-slate-900 break-words sm:text-2xl">
                  {stayAddress}
                </p>
              </div>
            ) : (
              <p className="text-2xl font-extrabold leading-tight text-slate-950 break-words sm:text-3xl">
                {fullStayAddress}
              </p>
            )}

            <p className="border-t border-slate-200 pt-3 text-base font-bold text-slate-800 break-words">
              {phrases.fromPrefix} {airportDisplay}
            </p>
          </div>

          {/* Plain text address below */}
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
            <p className="text-sm font-medium text-slate-900 break-words select-all">
              {fullStayAddress}
            </p>
          </div>

          {/* Share / Copy / WhatsApp + Open in Google Maps */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <button
              type="button"
              onClick={() => void handleShare()}
              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[#0F766E] px-3 py-2 text-xs font-semibold text-white hover:bg-teal-800 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
            >
              <Share2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Share</span>
            </button>

            <button
              type="button"
              onClick={() => void copyCardText()}
              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
            >
              {copied ? (
                <Check className="h-4 w-4 shrink-0 text-[#0F766E]" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4 shrink-0 text-[#0F766E]" aria-hidden="true" />
              )}
              <span>{copied ? 'Copied' : 'Copy text'}</span>
            </button>

            <a
              href={whatsappHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
            >
              <ExternalLink className="h-4 w-4 shrink-0 text-[#0F766E]" aria-hidden="true" />
              <span>WhatsApp</span>
            </a>
          </div>

          <a
            href={mapsHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[#0F766E] bg-teal-50 px-4 py-2 text-xs font-semibold text-[#0F766E] hover:bg-teal-100 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            <MapPin className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Open in Google Maps</span>
          </a>
        </div>
      </div>
    </div>
  );
};
