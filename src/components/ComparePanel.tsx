import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Info,
  Lightbulb,
  MapPin,
  Mic,
  RefreshCw,
  Send,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import type {
  BundleSource,
  EngineId,
  Price,
  RouteOption,
  SupportedLanguage,
  TransitSubmode,
  TripBundle,
  TripPlan,
} from '../types';
import { formatUpdatedAge } from '../lib/pwa';
import { startVoiceCapture, type VoiceController } from '../lib/voice';
import { formatDuration, formatPrice } from '../engine/validate';
import { CHAT_NOT_FOUND_TEXT, SEARCH_ENABLED } from '../engine/firebaseEngine';
import { EXAMPLE_RESEARCH_LABEL } from '../data/exampleZurich';
import { EngineBadge } from './EngineBadge';

type PublicFilter = 'recommended' | 'cheapest' | 'fastest' | 'fewest_changes' | 'safest_night';
type CabFilter = 'all' | 'cheapest' | 'fastest' | 'safest' | 'easiest';
type RentalFilter = 'price' | 'insurance' | 'no_hidden_fees' | 'open_late' | 'dropoff';

interface ComparePanelProps {
  plan: TripPlan;
  bundle: TripBundle | null;
  bundleLoadingStatus: string | null;
  isOnline: boolean;
  pickedRouteId: string | null;
  language: SupportedLanguage;
  quietHours: boolean;
  trainCancelled: boolean;
  translatedTitles: Record<string, string>;
  onRestoreTrain: () => void;
  onPickOption: (option: RouteOption) => void;
  onRedownloadBundle: () => void;
  onAskAboutOption?: (
    prefixedQuestion: string,
    optionId: string
  ) => Promise<{
    answer: string;
    engine: EngineId;
    nanoCheckedNote?: string | null;
    cloudFallbackNote?: string | null;
    answeredOffline?: boolean;
  } | null>;
}

const MAPS_LANG_MAP: Record<SupportedLanguage, string> = {
  English: 'en',
  Japanese: 'ja',
  Thai: 'th',
  French: 'fr',
  Spanish: 'es',
  German: 'de',
  Italian: 'it',
  Portuguese: 'pt',
  Chinese: 'zh-CN',
};

function buildWalkingMapsUrl(plan: TripPlan, language: SupportedLanguage): string {
  const destination =
    plan.hotel.address || plan.hotel.name || 'London Heathrow Hotel';
  const hl = MAPS_LANG_MAP[language] || 'en';
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}&travelmode=walking&hl=${encodeURIComponent(hl)}`;
}

function formatSubmodeBadge(option: RouteOption): string {
  if (option.submodeLabel) {
    return option.submodeLabel;
  }
  switch (option.transitSubmode) {
    case 'elizabeth_line':
      return 'Elizabeth line';
    case 'underground':
      return 'Underground';
    case 'overground':
      return 'Overground';
    case 'bus':
      return 'Bus';
    case 'walking':
      return 'Walking';
    case 'rail':
      return 'Rail';
    case 'black_cab':
      return 'Black Cab';
    case 'uber':
      return 'Uber';
    case 'bolt':
      return 'Bolt';
    case 'minicab':
      return 'Minicab';
    case 'rental':
      return 'Car Rental';
    default:
      return 'Route';
  }
}

function getNullPriceDisplay(option: RouteOption): string {
  const note = option.priceNote?.trim() || option.estimateNote?.trim();
  return note || 'Price: check with the provider';
}

function getOptionResearchStatus(option: RouteOption): 'official' | 'estimate' | null {
  return option.priceStatus ?? option.price?.researchStatus ?? null;
}

function formatEstimatedDisplay(
  price: Price,
  forceRange = false,
  option?: RouteOption
): string {
  if (!price) {
    return option ? getNullPriceDisplay(option) : 'Price: check with the provider';
  }
  if (price.min === 0 && price.max === 0) return 'Free';
  const formatted = formatPrice(price);
  const researchStatus = option ? getOptionResearchStatus(option) : price.researchStatus ?? null;
  if (researchStatus === 'official') {
    return formatted;
  }
  if (forceRange && price.min === price.max && researchStatus !== 'estimate') {
    const num = Math.round(price.min * 1.15);
    const symMatch = formatted.match(/^([^\d]+)/);
    const sym = symMatch ? symMatch[1] : '';
    return `Estimated ${formatted}–${sym}${num}`;
  }
  return `Estimated ${formatted}`;
}

function minPriceValue(opt: RouteOption): number {
  return opt.price ? opt.price.min : Number.MAX_SAFE_INTEGER;
}

function minDurationValue(opt: RouteOption): number {
  return opt.durationMin ? opt.durationMin.min : Number.MAX_SAFE_INTEGER;
}

function getClosingMinutes(opt: RouteOption): number | null {
  if (typeof opt.closingMinutes === 'number' && Number.isFinite(opt.closingMinutes)) {
    return opt.closingMinutes;
  }
  if (!opt.hours) return null;
  const match = opt.hours.match(/\bto\s+(\d{1,2}):(\d{2})\b/i);
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  return hh * 60 + mm;
}

function isNoHiddenFeesConfirmed(opt: RouteOption): boolean {
  if (opt.noHiddenFeesConfirmed === true) return true;
  if (Array.isArray(opt.hiddenFees) && opt.hiddenFees.length === 0) return true;
  return Boolean(opt.estimateNote && opt.estimateNote.toLowerCase().includes('no hidden'));
}

function hasHiddenFeesData(opt: RouteOption): boolean {
  if (isNoHiddenFeesConfirmed(opt)) return true;
  if (opt.noHiddenFeesConfirmed === false) return true;
  return Array.isArray(opt.hiddenFees) && opt.hiddenFees.length > 0;
}

function isOptionSourced(option: RouteOption, bundle: TripBundle | null): boolean {
  return (
    option.estimateBasis === 'grounded' &&
    Boolean(option.sourceUrl || option.price?.source) &&
    (bundle?.sources?.length ?? 0) > 0
  );
}

function formatDetailsPrice(
  price: Price,
  sourced: boolean,
  forceRange = false,
  option?: RouteOption
): string {
  if (!price) {
    return option ? getNullPriceDisplay(option) : 'Price: check with the provider';
  }
  if (price.min === 0 && price.max === 0) return 'Free';
  const researchStatus = option ? getOptionResearchStatus(option) : price.researchStatus ?? null;
  if (sourced || researchStatus === 'official') {
    const formatted = formatPrice(price);
    if (forceRange && price.min === price.max && researchStatus !== 'official') {
      const num = Math.round(price.min * 1.15);
      const symMatch = formatted.match(/^([^\d]+)/);
      const sym = symMatch ? symMatch[1] : '';
      return `${formatted}–${sym}${num}`;
    }
    return formatted;
  }
  return formatEstimatedDisplay(price, forceRange, option);
}

function getSavedSourcesForOption(
  option: RouteOption,
  bundle: TripBundle | null
): BundleSource[] {
  const result: BundleSource[] = [];
  const seen = new Set<string>();
  const addUrl = (url: string | null | undefined, title?: string) => {
    const trimmed = url?.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    result.push({ title: title?.trim() || trimmed, url: trimmed });
  };
  for (const url of option.sourceUrls ?? []) {
    addUrl(url, url);
  }
  addUrl(option.sourceUrl, option.title);
  addUrl(option.price?.source, option.title);
  if (!option.sourceUrls || option.sourceUrls.length === 0) {
    for (const src of bundle?.sources ?? []) {
      addUrl(src.url, src.title);
    }
  }
  return result;
}

function getOptionBadge(
  option: RouteOption,
  plan: TripPlan,
  bundle: TripBundle | null
): { label: 'TfL Licensed' | 'Verified' | 'Official' | 'Estimated'; isGrey: boolean } {
  const researchStatus = getOptionResearchStatus(option);
  if (researchStatus === 'official') {
    return { label: 'Official', isGrey: false };
  }
  if (researchStatus === 'estimate') {
    return { label: 'Estimated', isGrey: true };
  }

  const isWalk = Boolean(option.isWalking || option.transitSubmode === 'walking');
  if (option.mode === 'public' && !isWalk) {
    const airportText = `${plan.airport.iata ?? ''} ${plan.airport.name ?? ''}`.toLowerCase();
    const isLondon =
      airportText.includes('lhr') ||
      airportText.includes('heathrow') ||
      airportText.includes('london');
    const isTflSubmode =
      option.transitSubmode === 'underground' ||
      option.transitSubmode === 'overground' ||
      option.transitSubmode === 'elizabeth_line' ||
      option.transitSubmode === 'bus';
    const text = `${option.title} ${option.directions ?? ''}`.toLowerCase();
    const isNonTflService =
      /\b(shuttle|hotel hoppa|national express|heathrow express|coach)\b/.test(text);

    if (isLondon && isTflSubmode && !isNonTflService) {
      return { label: 'TfL Licensed', isGrey: false };
    }
  }

  if (isOptionSourced(option, bundle)) {
    return { label: 'Verified', isGrey: false };
  }

  return { label: 'Estimated', isGrey: true };
}

const ContactButtons: React.FC<{ option: RouteOption; includeSecondaryPhone?: boolean }> = ({
  option,
  includeSecondaryPhone = false,
}) => {
  const phoneHref = option.phone?.trim()
    ? `tel:${option.phone.replace(/[^\d+]/g, '')}`
    : null;
  const phone2Href =
    includeSecondaryPhone && option.phone2?.trim()
      ? `tel:${option.phone2.replace(/[^\d+]/g, '')}`
      : null;
  const websiteHref =
    option.website?.trim() && /^https?:\/\//i.test(option.website.trim())
      ? option.website.trim()
      : null;
  const whatsappDigits = option.whatsapp ? option.whatsapp.replace(/\D/g, '') : '';
  const whatsappHref =
    whatsappDigits.length >= 6 ? `https://wa.me/${whatsappDigits}` : null;

  if (!phoneHref && !phone2Href && !websiteHref && !whatsappHref) {
    return null;
  }

  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {phoneHref && (
        <a
          href={phoneHref}
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Call
        </a>
      )}
      {phone2Href && (
        <a
          href={phone2Href}
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Call 2
        </a>
      )}
      {websiteHref && (
        <a
          href={websiteHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          Website
        </a>
      )}
      {whatsappHref && (
        <a
          href={whatsappHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
        >
          WhatsApp
        </a>
      )}
    </div>
  );
};

function getPracticalTips(option: RouteOption): string[] {
  if (option.tips && option.tips.length > 0) {
    return option.tips;
  }
  switch (option.transitSubmode) {
    case 'elizabeth_line':
      return [
        'Tap credit card or phone at the purple gate — no paper ticket needed.',
        'Step-free platforms with luggage space; frequent departures.',
      ];
    case 'underground':
      return [
        'Tap contactless bank card or Oyster on entry and exit.',
        'Board at the front or rear carriages for extra space with bags.',
      ];
    case 'bus':
      return [
        'Tap contactless card or Oyster beside the driver; cash is not accepted.',
        'Check the illuminated stop display and press Stop before your hotel stop.',
      ];
    case 'walking':
      return [
        'Use the covered/lit pedestrian signs directly from the terminal.',
        'Keep valuables zipped if walking with suitcases.',
      ];
    case 'black_cab':
      return [
        'Only board at the signed official taxi rank outside Arrivals.',
        'Official taxis run on the meter and accept contactless cards.',
      ];
    case 'uber':
    case 'bolt':
      return [
        'Request only after collecting luggage so you avoid waiting fees.',
        'Match the vehicle registration plate in your app at the signed pickup bay.',
      ];
    case 'minicab':
      return [
        'Confirm your driver name and booking reference at the arrivals meet zone.',
        'Share your flight number when booking so pickup adjusts for delays.',
      ];
    case 'rental':
      return [
        'Photograph vehicle bodywork and fuel gauge before driving out.',
        'Confirm city congestion tolls and hotel overnight parking fees.',
      ];
    default:
      return [
        'Keep your hotel name and address saved offline in Porter.',
      ];
  }
}

export const ComparePanel: React.FC<ComparePanelProps> = ({
  plan,
  bundle,
  bundleLoadingStatus,
  isOnline,
  pickedRouteId,
  language,
  quietHours,
  trainCancelled,
  translatedTitles,
  onRestoreTrain,
  onPickOption,
  onRedownloadBundle,
  onAskAboutOption,
}) => {
  const [publicFilter, setPublicFilter] = useState<PublicFilter>('recommended');
  const [cabFilter, setCabFilter] = useState<CabFilter>('all');
  const [rentalFilter, setRentalFilter] = useState<RentalFilter>('price');
  const [detailsOption, setDetailsOption] = useState<RouteOption | null>(null);
  const [detailsQuestion, setDetailsQuestion] = useState('');
  const [detailsAnswer, setDetailsAnswer] = useState<{
    text: string;
    engine: EngineId;
    nanoCheckedNote?: string | null;
    cloudFallbackNote?: string | null;
    answeredOffline?: boolean;
  } | null>(null);
  const [detailsAsking, setDetailsAsking] = useState(false);
  const [detailsAskError, setDetailsAskError] = useState<string | null>(null);
  const [detailsRecording, setDetailsRecording] = useState(false);
  const [detailsVoiceError, setDetailsVoiceError] = useState<string | null>(null);
  const [showDetailsSources, setShowDetailsSources] = useState(false);
  const [showNextSteps, setShowNextSteps] = useState(false);
  const detailsVoiceRef = useRef<VoiceController | null>(null);
  const detailsBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      detailsVoiceRef.current?.stop();
    };
  }, []);

  const openDetails = (option: RouteOption) => {
    detailsVoiceRef.current?.stop();
    setDetailsOption(option);
    setDetailsQuestion('');
    setDetailsAnswer(null);
    setDetailsAskError(null);
    setDetailsAsking(false);
    setDetailsRecording(false);
    setDetailsVoiceError(null);
    setShowDetailsSources(false);
    setShowNextSteps(pickedRouteId === option.id);
  };

  const closeDetails = () => {
    detailsVoiceRef.current?.stop();
    setDetailsOption(null);
    setDetailsQuestion('');
    setDetailsAnswer(null);
    setDetailsAskError(null);
    setDetailsAsking(false);
    setDetailsRecording(false);
    setDetailsVoiceError(null);
    setShowDetailsSources(false);
    setShowNextSteps(false);
  };

  const handlePickAndShowNextSteps = (option: RouteOption) => {
    onPickOption(option);
    if (!detailsOption || detailsOption.id !== option.id) {
      openDetails(option);
    }
    setShowNextSteps(true);
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        detailsBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
  };

  const sendDetailsQuestion = async (rawText: string) => {
    if (!detailsOption || !onAskAboutOption || detailsAsking) return;
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const optionTitle = translatedTitles[detailsOption.id] ?? detailsOption.title;
    const prefixedQuestion = `${optionTitle}: ${trimmed}`;

    setDetailsVoiceError(null);
    setDetailsAsking(true);
    setDetailsAskError(null);
    try {
      const res = await onAskAboutOption(prefixedQuestion, detailsOption.id);
      if (res) {
        setDetailsAnswer({
          text: res.answer,
          engine: res.engine,
          nanoCheckedNote: res.nanoCheckedNote ?? null,
          cloudFallbackNote: res.cloudFallbackNote ?? null,
          answeredOffline: res.answeredOffline ?? !isOnline,
        });
        setDetailsQuestion('');
      }
    } catch {
      setDetailsAnswer({
        text: CHAT_NOT_FOUND_TEXT,
        engine: 'template',
        nanoCheckedNote: null,
        cloudFallbackNote: null,
        answeredOffline: !isOnline,
      });
    } finally {
      setDetailsAsking(false);
    }
  };

  const handleDetailsAskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await sendDetailsQuestion(detailsQuestion);
  };

  const handleDetailsMicToggle = () => {
    if (!isOnline) {
      setDetailsVoiceError('Needs a connection');
      return;
    }

    if (detailsRecording) {
      detailsVoiceRef.current?.stop();
      setDetailsRecording(false);
      return;
    }

    setDetailsVoiceError(null);
    setDetailsRecording(true);
    detailsVoiceRef.current = startVoiceCapture({
      onTranscript: (spokenText) => {
        setDetailsQuestion(spokenText);
      },
      onError: (msg) => {
        setDetailsVoiceError(msg);
      },
      onStop: () => {
        setDetailsRecording(false);
      },
    });
  };

  const updatedLabel =
    formatUpdatedAge(bundle?.lastUpdated ?? plan.lastUpdated) ?? 'Updated 0m ago';

  const hasBundle = Boolean(bundle && Array.isArray(bundle.options) && bundle.options.length > 0);
  const allOptions = useMemo(
    () => (bundle?.options ?? []).filter((o) => o.verified !== false),
    [bundle]
  );

  // Max 10 verified per box; filters strictly re-order only (never delete); unknown values sort LAST
  const { publicOptions, publicNotEnoughData } = useMemo(() => {
    let list = allOptions.filter((o) => o.mode === 'public').slice(0, 10);
    if (trainCancelled) {
      list = list.filter(
        (o) => o.transitSubmode === 'bus' || o.isWalking || o.transitSubmode === 'walking'
      );
    }

    const sorted = [...list];
    let missingCount = 0;
    switch (publicFilter) {
      case 'cheapest':
        missingCount = list.filter((o) => o.price === null).length;
        sorted.sort((a, b) => minPriceValue(a) - minPriceValue(b));
        break;
      case 'fastest':
        missingCount = list.filter((o) => o.durationMin === null).length;
        sorted.sort((a, b) => minDurationValue(a) - minDurationValue(b));
        break;
      case 'fewest_changes':
        missingCount = list.filter((o) => o.transfers === null || o.transfers === undefined).length;
        sorted.sort(
          (a, b) =>
            (a.transfers ?? Number.MAX_SAFE_INTEGER) - (b.transfers ?? Number.MAX_SAFE_INTEGER) ||
            minDurationValue(a) - minDurationValue(b)
        );
        break;
      case 'safest_night': {
        const knownScore = (o: RouteOption) =>
          o.nightSafe === true ? 2 : o.nightSafe === false ? 1 : 0;
        missingCount = list.filter(
          (o) => o.nightSafe === null || o.nightSafe === undefined
        ).length;
        sorted.sort(
          (a, b) =>
            knownScore(b) - knownScore(a) ||
            (a.walkMinutes ?? Number.MAX_SAFE_INTEGER) -
              (b.walkMinutes ?? Number.MAX_SAFE_INTEGER)
        );
        break;
      }
      case 'recommended':
      default:
        missingCount = 0;
        sorted.sort(
          (a, b) =>
            Number(Boolean(b.recommended)) - Number(Boolean(a.recommended)) ||
            minDurationValue(a) - minDurationValue(b)
        );
        break;
    }
    return {
      publicOptions: sorted,
      publicNotEnoughData: list.length > 0 && missingCount * 2 > list.length,
    };
  }, [allOptions, publicFilter, trainCancelled]);

  const { cabOptions, cabNotEnoughData } = useMemo(() => {
    const list = allOptions.filter((o) => o.mode === 'taxi').slice(0, 10);
    const sorted = [...list];
    let missingCount = 0;
    switch (cabFilter) {
      case 'cheapest':
        missingCount = list.filter((o) => o.price === null).length;
        sorted.sort((a, b) => minPriceValue(a) - minPriceValue(b));
        break;
      case 'fastest':
        missingCount = list.filter((o) => o.durationMin === null).length;
        sorted.sort((a, b) => minDurationValue(a) - minDurationValue(b));
        break;
      case 'safest': {
        const safetyKnown = (o: RouteOption) =>
          o.documentedLicensed !== null && o.documentedLicensed !== undefined
            ? true
            : o.nightSafe !== null && o.nightSafe !== undefined;
        const safetyScore = (o: RouteOption) => {
          if (!safetyKnown(o)) return 0;
          if (o.documentedLicensed || o.transitSubmode === 'black_cab') return 3;
          if (o.nightSafe === true) return 2;
          return 1;
        };
        missingCount = list.filter((o) => !safetyKnown(o)).length;
        sorted.sort(
          (a, b) =>
            safetyScore(b) - safetyScore(a) || minDurationValue(a) - minDurationValue(b)
        );
        break;
      }
      case 'easiest': {
        const pickupKnown = (o: RouteOption) =>
          (o.pickupWalkMinutes !== null && o.pickupWalkMinutes !== undefined) ||
          o.walkMinutes !== null ||
          Boolean(o.pickupDocumented);
        const pickupRank = (o: RouteOption) => {
          if (!pickupKnown(o)) return Number.MAX_SAFE_INTEGER;
          if (typeof o.pickupWalkMinutes === 'number') return o.pickupWalkMinutes;
          if (typeof o.walkMinutes === 'number') return o.walkMinutes;
          return o.transitSubmode === 'black_cab' ? 0 : 1;
        };
        missingCount = list.filter((o) => !pickupKnown(o)).length;
        sorted.sort(
          (a, b) =>
            pickupRank(a) - pickupRank(b) ||
            Number(b.transitSubmode === 'black_cab') - Number(a.transitSubmode === 'black_cab') ||
            minDurationValue(a) - minDurationValue(b)
        );
        break;
      }
      case 'all':
      default:
        missingCount = 0;
        break;
    }
    return {
      cabOptions: sorted,
      cabNotEnoughData: cabFilter !== 'all' && list.length > 0 && missingCount * 2 > list.length,
    };
  }, [allOptions, cabFilter]);

  const { rentalOptions, rentalNotEnoughData } = useMemo(() => {
    const list = allOptions.filter((o) => o.mode === 'rental').slice(0, 10);
    const sorted = [...list];
    let missingCount = 0;

    if (rentalFilter === 'insurance') {
      missingCount = list.filter(
        (o) => o.insuranceIncluded === null || o.insuranceIncluded === undefined
      ).length;
      const insRank = (o: RouteOption) =>
        o.insuranceIncluded === true ? 2 : o.insuranceIncluded === false ? 1 : 0;
      sorted.sort(
        (a, b) => insRank(b) - insRank(a) || minPriceValue(a) - minPriceValue(b)
      );
    } else if (rentalFilter === 'no_hidden_fees') {
      missingCount = list.filter((o) => !hasHiddenFeesData(o)).length;
      const feeRank = (o: RouteOption) => {
        if (!hasHiddenFeesData(o)) return 0;
        return isNoHiddenFeesConfirmed(o) ? 2 : 1;
      };
      sorted.sort(
        (a, b) =>
          feeRank(b) - feeRank(a) ||
          (a.hiddenFees?.length ?? Number.MAX_SAFE_INTEGER) -
            (b.hiddenFees?.length ?? Number.MAX_SAFE_INTEGER) ||
          minPriceValue(a) - minPriceValue(b)
      );
    } else if (rentalFilter === 'open_late') {
      missingCount = list.filter((o) => getClosingMinutes(o) === null).length;
      sorted.sort((a, b) => {
        const aClose = getClosingMinutes(a);
        const bClose = getClosingMinutes(b);
        if (aClose === null && bClose === null) return 0;
        if (aClose === null) return 1;
        if (bClose === null) return -1;
        return bClose - aClose;
      });
    } else if (rentalFilter === 'dropoff') {
      missingCount = list.filter(
        (o) => o.differentDropOffFee === null || o.differentDropOffFee === undefined
      ).length;
      sorted.sort((a, b) => {
        const aFee =
          typeof a.differentDropOffFee === 'number'
            ? a.differentDropOffFee
            : Number.MAX_SAFE_INTEGER;
        const bFee =
          typeof b.differentDropOffFee === 'number'
            ? b.differentDropOffFee
            : Number.MAX_SAFE_INTEGER;
        return aFee - bFee || (a.dropOffLocation ?? '').localeCompare(b.dropOffLocation ?? '');
      });
    } else {
      missingCount = list.filter((o) => o.price === null).length;
      sorted.sort((a, b) => minPriceValue(a) - minPriceValue(b));
    }

    return {
      rentalOptions: sorted,
      rentalNotEnoughData: list.length > 0 && missingCount * 2 > list.length,
    };
  }, [allOptions, rentalFilter]);

  const hotelLabel = plan.hotel.name || plan.hotel.address || 'your hotel';
  const showOfflineBanner =
    typeof navigator !== 'undefined' ? navigator.onLine === false : !isOnline;
  const isExampleTrip = Boolean(bundle?.isSample || plan.isSample);
  const effectiveEstimateNotice = isExampleTrip
    ? EXAMPLE_RESEARCH_LABEL
    : !SEARCH_ENABLED && bundle && !bundle.isSample
      ? 'Estimates from typical rates. Live search is switched off in this demo.'
      : bundle?.estimateNotice;

  return (
    <section aria-label="Compare routes" className="flex flex-col gap-3">
      {/* Compact status & action header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-bold text-slate-900 break-words">
            Compare for {hotelLabel}
          </h2>
          <p className="text-xs text-slate-600 tabular-nums break-words">
            {updatedLabel} · Porter in your pocket · Your full arrival plan, online or offline
          </p>
        </div>

        <button
          type="button"
          disabled={!isOnline || Boolean(bundleLoadingStatus)}
          onClick={onRedownloadBundle}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-[#0F766E]"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 text-[#0F766E] ${bundleLoadingStatus ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Re-download Trip Info</span>
        </button>
      </div>

      {/* Loading / Offline / Typical rates notices */}
      {bundleLoadingStatus && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-teal-200 bg-teal-50 px-3.5 py-2.5 text-xs font-medium text-teal-950"
        >
          <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-[#0F766E]" aria-hidden="true" />
          <span>{bundleLoadingStatus}</span>
        </div>
      )}

      {showOfflineBanner && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-950"
        >
          Offline - using saved trip info
        </div>
      )}

      {(isExampleTrip || !quietHours) && effectiveEstimateNotice && !bundleLoadingStatus && (
        <div
          role="note"
          className="flex items-start gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs text-slate-700"
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#0F766E]" aria-hidden="true" />
          <span>{effectiveEstimateNotice}</span>
        </div>
      )}

      {trainCancelled && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-950"
        >
          <span className="font-semibold">Scenario active: Train cancelled</span>
          <button
            type="button"
            onClick={onRestoreTrain}
            className="font-semibold text-[#0F766E] underline hover:text-teal-800"
          >
            Restore train option
          </button>
        </div>
      )}

      {/* Missing Bundle UX: never show blank boxes */}
      {!hasBundle ? (
        bundleLoadingStatus ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-xs">
            <RefreshCw className="h-5 w-5 animate-spin text-[#0F766E]" aria-hidden="true" />
            <p className="text-sm font-medium text-slate-700">{bundleLoadingStatus}</p>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-xs">
            <p className="text-sm font-semibold text-slate-900">
              Trip info not saved yet - please re-save trip to download offline info
            </p>
            <button
              type="button"
              disabled={!isOnline || Boolean(bundleLoadingStatus)}
              onClick={onRedownloadBundle}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#0F766E] px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Re-download Trip Info</span>
            </button>
          </div>
        )
      ) : (
        <>
          {/* 3 Boxes: stacked on phone (380px each), side-by-side left-to-right on desktop (420px each) */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {/* BOX 1: PUBLIC TRANSPORT */}
            <section
              aria-label="Public Transport"
              className="flex h-[380px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs md:h-[420px]"
            >
              <div className="shrink-0 border-b border-slate-100 px-3.5 py-3">
                <h3 className="text-sm font-bold text-slate-900">Public Transport</h3>
                <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Public transport filters">
                  {(
                    [
                      { id: 'recommended', label: 'Recommended' },
                      { id: 'cheapest', label: 'Cheapest' },
                      { id: 'fastest', label: 'Fastest' },
                      { id: 'fewest_changes', label: 'Fewer changes' },
                      { id: 'safest_night', label: 'Safest at night' },
                    ] as const
                  ).map((f) => {
                    const active = publicFilter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() =>
                          setPublicFilter(active && f.id !== 'recommended' ? 'recommended' : f.id)
                        }
                        className={`min-h-[32px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition-colors ${
                          active
                            ? 'border-[#0F766E] bg-teal-50 text-[#0F766E]'
                            : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>
                {publicNotEnoughData && (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Not enough data to rank by this.
                  </p>
                )}
              </div>

              <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
                {publicOptions.map((option) => {
                  const isPicked = pickedRouteId === option.id;
                  const displayTitle = translatedTitles[option.id] ?? option.title;
                  const isWalkOption = Boolean(option.isWalking || option.transitSubmode === 'walking');
                  const badge = getOptionBadge(option, plan, bundle);

                  return (
                    <article
                      key={option.id}
                      className={`rounded-xl p-3 ${
                        isPicked
                          ? 'border-2 border-[#0F766E] bg-teal-50/20'
                          : 'border border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-[11px] font-semibold text-slate-500">
                            {formatSubmodeBadge(option)}
                          </span>
                          <h4 className="text-sm font-bold text-slate-900">{displayTitle}</h4>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          {option.recommended && (
                            <span className="rounded-md border border-teal-200 bg-teal-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#0F766E]">
                              Recommended
                            </span>
                          )}
                          <span
                            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                              badge.isGrey
                                ? 'border-slate-200 bg-slate-100 text-slate-700'
                                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            }`}
                          >
                            {!badge.isGrey && <ShieldCheck className="h-3 w-3" aria-hidden="true" />}
                            {badge.label}
                          </span>
                        </div>
                      </div>

                      <div className="mt-1.5 flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-bold text-slate-900 tabular-nums">
                          {formatEstimatedDisplay(option.price, false, option)}
                        </span>
                        <span className="font-medium text-slate-600 tabular-nums">
                          {formatDuration(option.durationMin)}
                        </span>
                      </div>

                      {option.price && (option.priceNote || option.price.note) && (
                        <p className="mt-1 text-[11px] text-slate-500">
                          {option.priceNote || option.price.note}
                        </p>
                      )}

                      {option.steps.length > 0 && (
                        <p className="mt-1.5 text-xs leading-relaxed text-slate-700">
                          {option.steps.join(' · ')}
                        </p>
                      )}

                      {option.directions && (
                        <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                          {option.directions}
                        </p>
                      )}

                      {false && <ContactButtons option={option} />}

                      {/* Google Maps ONLY for Walking option */}
                      {isWalkOption && (
                        <a
                          href={buildWalkingMapsUrl(plan, language)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-[#0F766E] bg-teal-50 px-3 py-2 text-xs font-semibold text-[#0F766E] hover:bg-teal-100"
                        >
                          <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>Walking route in Google Maps</span>
                        </a>
                      )}

                      <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => openDetails(option)}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          Details
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePickAndShowNextSteps(option)}
                          aria-pressed={isPicked}
                          className={`inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold ${
                            isPicked
                              ? 'border border-[#0F766E] bg-teal-50 text-[#0F766E]'
                              : 'bg-[#0F766E] text-white hover:bg-teal-800'
                          }`}
                        >
                          {isPicked && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                          <span>{isPicked ? 'Picked' : 'Pick'}</span>
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>

            {/* BOX 2: MINI CABS / CABS (filters re-order only) */}
            <section
              aria-label="Mini Cabs / Cabs"
              className="flex h-[380px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs md:h-[420px]"
            >
              <div className="shrink-0 border-b border-slate-100 px-3.5 py-3">
                <h3 className="text-sm font-bold text-slate-900">Mini Cabs / Cabs</h3>
                <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Mini cabs and cabs filters">
                  {(
                    [
                      { id: 'cheapest', label: 'Cheapest' },
                      { id: 'fastest', label: 'Fastest' },
                      { id: 'safest', label: 'Safest' },
                      { id: 'easiest', label: 'Easiest pickup' },
                    ] as const
                  ).map((f) => {
                    const active = cabFilter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setCabFilter(active ? 'all' : f.id)}
                        className={`min-h-[32px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition-colors ${
                          active
                            ? 'border-[#0F766E] bg-teal-50 text-[#0F766E]'
                            : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>
                {cabNotEnoughData && (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Not enough data to rank by this.
                  </p>
                )}
              </div>

              <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
                {cabOptions.map((option) => {
                  const isPicked = pickedRouteId === option.id;
                  const displayTitle = translatedTitles[option.id] ?? option.title;
                  const badge = getOptionBadge(option, plan, bundle);
                  const isAppOrMinicab =
                    option.transitSubmode === 'uber' ||
                    option.transitSubmode === 'bolt' ||
                    option.transitSubmode === 'minicab' ||
                    option.transitSubmode === 'black_cab';

                  return (
                    <article
                      key={option.id}
                      className={`rounded-xl p-3 ${
                        isPicked
                          ? 'border-2 border-[#0F766E] bg-teal-50/20'
                          : 'border border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-[11px] font-semibold text-slate-500">
                            {formatSubmodeBadge(option)}
                          </span>
                          <h4 className="text-sm font-bold text-slate-900">{displayTitle}</h4>
                        </div>
                        <span
                          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                            badge.isGrey
                              ? 'border-slate-200 bg-slate-100 text-slate-700'
                              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          }`}
                        >
                          {!badge.isGrey && <ShieldCheck className="h-3 w-3" aria-hidden="true" />}
                          {badge.label}
                        </span>
                      </div>

                      <div className="mt-1.5 flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-bold text-slate-900 tabular-nums">
                          {formatEstimatedDisplay(option.price, isAppOrMinicab, option)}
                        </span>
                        <span className="font-medium text-slate-600 tabular-nums">
                          {formatDuration(option.durationMin)}
                        </span>
                      </div>

                      {option.price && (option.priceNote || option.estimateNote) && (
                        <p className="mt-1 text-[11px] text-slate-500">
                          {option.priceNote || option.estimateNote}
                        </p>
                      )}

                      {(option.steps[0] || option.facts?.[0]) && (
                        <p className="mt-1.5 text-xs leading-relaxed text-slate-700">
                          {option.steps[0] ?? option.facts?.[0]}
                        </p>
                      )}

                      {false && <ContactButtons option={option} />}

                      <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => openDetails(option)}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          Details
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePickAndShowNextSteps(option)}
                          aria-pressed={isPicked}
                          className={`inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold ${
                            isPicked
                              ? 'border border-[#0F766E] bg-teal-50 text-[#0F766E]'
                              : 'bg-[#0F766E] text-white hover:bg-teal-800'
                          }`}
                        >
                          {isPicked && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                          <span>{isPicked ? 'Picked' : 'Pick'}</span>
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>

            {/* BOX 3: RENTAL COMPANIES */}
            <section
              aria-label="Rental Companies"
              className="flex h-[380px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs md:h-[420px]"
            >
              <div className="shrink-0 border-b border-slate-100 px-3.5 py-3">
                <h3 className="text-sm font-bold text-slate-900">Rental Companies</h3>
                <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Rental company filters">
                  {(
                    [
                      { id: 'price', label: 'Cheapest' },
                      { id: 'insurance', label: 'Insurance included' },
                      { id: 'no_hidden_fees', label: 'No hidden fees' },
                      { id: 'open_late', label: 'Open late' },
                      { id: 'dropoff', label: 'Drop-off elsewhere' },
                    ] as const
                  ).map((f) => {
                    const active = rentalFilter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setRentalFilter(f.id)}
                        className={`min-h-[32px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition-colors ${
                          active
                            ? 'border-[#0F766E] bg-teal-50 text-[#0F766E]'
                            : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>
                {rentalNotEnoughData && (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Not enough data to rank by this.
                  </p>
                )}
              </div>

              <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
                {rentalOptions.map((option) => {
                  const isPicked = pickedRouteId === option.id;
                  const displayTitle = translatedTitles[option.id] ?? option.title;
                  const badge = getOptionBadge(option, plan, bundle);
                  const noFeesConfirmed = isNoHiddenFeesConfirmed(option);

                  return (
                    <article
                      key={option.id}
                      className={`rounded-xl p-3 ${
                        isPicked
                          ? 'border-2 border-[#0F766E] bg-teal-50/20'
                          : 'border border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-[11px] font-semibold text-slate-500">
                            {option.providerName || 'Rental desk'}
                          </span>
                          <h4 className="text-sm font-bold text-slate-900">{displayTitle}</h4>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <span
                            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                              badge.isGrey
                                ? 'border-slate-200 bg-slate-100 text-slate-700'
                                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            }`}
                          >
                            {!badge.isGrey && <ShieldCheck className="h-3 w-3" aria-hidden="true" />}
                            {badge.label}
                          </span>
                          {option.insuranceIncluded && (
                            <span className="rounded-md border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-semibold text-[#0F766E]">
                              Insurance incl.
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="mt-1.5 flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-bold text-slate-900 tabular-nums">
                          {formatEstimatedDisplay(option.price, false, option)}
                        </span>
                        <span className="font-medium text-slate-600 tabular-nums">
                          {formatDuration(option.durationMin)}
                        </span>
                      </div>

                      <dl className="mt-2 space-y-1 text-[11px] text-slate-600">
                        {option.hours && (
                          <div className="flex justify-between gap-2">
                            <dt className="font-medium text-slate-500 shrink-0">Hours</dt>
                            <dd className="text-right text-slate-800">{option.hours}</dd>
                          </div>
                        )}
                        <div className="flex justify-between gap-2">
                          <dt className="font-medium text-slate-500 shrink-0">Drop-off</dt>
                          <dd className="text-right text-slate-800">
                            {option.dropOffLocation || 'Airport return'}
                          </dd>
                        </div>
                        {option.differentDropOffNote && (
                          <div className="flex justify-between gap-2">
                            <dt className="font-medium text-slate-500 shrink-0">One-way</dt>
                            <dd className="text-right text-slate-800">
                              {option.differentDropOffNote}
                            </dd>
                          </div>
                        )}
                        <div className="flex justify-between gap-2">
                          <dt className="font-medium text-slate-500 shrink-0">Insurance</dt>
                          <dd className="text-right text-slate-800">
                            {option.insuranceIncluded === true
                              ? 'Included'
                              : option.insuranceIncluded === false
                                ? 'Basic cover at desk'
                                : 'Not confirmed'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="font-medium text-slate-500 shrink-0">Fees</dt>
                          <dd className="text-right text-slate-700">
                            {noFeesConfirmed
                              ? 'No hidden fees'
                              : option.hiddenFees && option.hiddenFees.length > 0
                                ? option.hiddenFees.join(', ')
                                : 'Not confirmed'}
                          </dd>
                        </div>
                      </dl>

                      {false && <ContactButtons option={option} />}

                      <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => openDetails(option)}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          Details
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePickAndShowNextSteps(option)}
                          aria-pressed={isPicked}
                          className={`inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-semibold ${
                            isPicked
                              ? 'border border-[#0F766E] bg-teal-50 text-[#0F766E]'
                              : 'bg-[#0F766E] text-white hover:bg-teal-800'
                          }`}
                        >
                          {isPicked && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                          <span>{isPicked ? 'Picked' : 'Pick'}</span>
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          </div>

          {/* 9I. Disclaimer directly under Compare */}
          <p className="text-center text-xs text-slate-500">
            Estimates only. Double-check price with provider before you travel.
          </p>
        </>
      )}

      {/* 9C & 9L. Details popup/modal on the same screen (never scrolls to top Chatboard) */}
      {detailsOption && (() => {
        const detailsBadge = getOptionBadge(detailsOption, plan, bundle);
        const sourced = isOptionSourced(detailsOption, bundle);
        const optionFacts = (detailsOption.facts ?? []).filter(
          (f): f is string => typeof f === 'string' && f.trim().length > 0
        );
        const optionTips = (detailsOption.tips ?? [])
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .slice(0, 6);
        const hasHiddenFees = Boolean(
          detailsOption.hiddenFees && detailsOption.hiddenFees.length > 0
        );
        const hasInsurance =
          detailsOption.insuranceIncluded !== null &&
          detailsOption.insuranceIncluded !== undefined;
        const hasDropOff =
          detailsOption.mode === 'rental' && Boolean(detailsOption.dropOffLocation);
        const nightSafetyNote = detailsOption.scamWarning
          ? detailsOption.scamWarning
          : detailsOption.nightSafe === false
            ? 'Late-night service may pause — check the departure board or ask staff.'
            : bundle?.nightSafetyNote ?? null;
        const hasGoodToKnow =
          hasHiddenFees ||
          hasInsurance ||
          hasDropOff ||
          Boolean(detailsOption.differentDropOffNote) ||
          Boolean(nightSafetyNote);
        const savedSources = getSavedSourcesForOption(detailsOption, bundle);

        return (
          <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 sm:items-center sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="route-details-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeDetails();
            }}
          >
            <div className="flex max-h-[85vh] w-full max-w-[480px] flex-col overflow-hidden rounded-t-3xl border border-slate-200 bg-white shadow-xl sm:rounded-2xl">
              <div className="shrink-0 space-y-1.5 border-b border-slate-100 px-5 pt-4 pb-3">
                <div className="flex items-start justify-between gap-3">
                  <h3
                    id="route-details-title"
                    className="min-w-0 flex-1 break-words pt-1 text-sm font-bold leading-snug text-slate-900"
                  >
                    {translatedTitles[detailsOption.id] ?? detailsOption.title}
                  </h3>
                  <button
                    type="button"
                    onClick={closeDetails}
                    aria-label="Close details"
                    className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
                  >
                    <X className="h-5 w-5" aria-hidden="true" />
                  </button>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-500">
                    {formatSubmodeBadge(detailsOption)}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                      detailsBadge.isGrey
                        ? 'border-slate-200 bg-slate-100 text-slate-700'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    }`}
                  >
                    {!detailsBadge.isGrey && (
                      <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                    )}
                    {detailsBadge.label}
                  </span>
                </div>
                {detailsOption.providerName && (
                  <p className="min-w-0 break-words text-xs text-slate-500">
                    {detailsOption.providerName}
                  </p>
                )}
              </div>

              <div
                ref={detailsBodyRef}
                className="min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-5 py-4 text-sm text-slate-700"
              >
                {(showNextSteps || pickedRouteId === detailsOption.id) && (() => {
                  const hasNextStepPhone = Boolean(detailsOption.phone?.trim());
                  const hasNextStepWebsite = Boolean(
                    detailsOption.website?.trim() &&
                      /^https?:\/\//i.test(detailsOption.website.trim())
                  );
                  const hasNextStepWhatsapp = Boolean(
                    detailsOption.whatsapp &&
                      detailsOption.whatsapp.replace(/\D/g, '').length >= 6
                  );
                  const hasNextStepContact =
                    hasNextStepPhone || hasNextStepWebsite || hasNextStepWhatsapp;
                  const nextStepTips = optionTips.slice(0, 3);

                  return (
                    <section
                      aria-label="Next steps"
                      className="space-y-2.5 rounded-xl border-2 border-[#0F766E] bg-teal-50/40 p-3.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-bold uppercase tracking-wide text-[#0F766E]">
                          Next steps
                        </p>
                        {pickedRouteId === detailsOption.id && (
                          <span className="inline-flex items-center gap-1 rounded-md border border-[#0F766E] bg-white px-2 py-0.5 text-[11px] font-semibold text-[#0F766E]">
                            <Check className="h-3 w-3" aria-hidden="true" />
                            <span>Picked</span>
                          </span>
                        )}
                      </div>

                      {hasNextStepContact ? (
                        <ContactButtons option={detailsOption} />
                      ) : (
                        <p className="text-xs text-slate-700">
                          No contact details saved for this option.
                        </p>
                      )}

                      {nextStepTips.length > 0 && (
                        <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-slate-800">
                          {nextStepTips.map((tip, idx) => (
                            <li key={idx}>{tip}</li>
                          ))}
                        </ul>
                      )}
                    </section>
                  );
                })()}

                {/* Price and time */}
                <div className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm">
                  <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <p className="min-w-0 max-w-full break-words font-bold text-slate-900 tabular-nums">
                      {formatDetailsPrice(
                        detailsOption.price,
                        sourced,
                        detailsOption.mode === 'taxi',
                        detailsOption
                      )}
                    </p>
                    <span className="min-w-0 max-w-full break-words font-semibold text-slate-700 tabular-nums">
                      {formatDuration(detailsOption.durationMin)}
                    </span>
                  </div>
                  {detailsOption.price && (detailsOption.priceNote || detailsOption.estimateNote) && (
                    <p className="min-w-0 break-words text-xs text-slate-500">
                      {detailsOption.priceNote || detailsOption.estimateNote}
                    </p>
                  )}
                  {detailsOption.durationNote && (
                    <p className="min-w-0 break-words text-xs text-slate-500">
                      {detailsOption.durationNote}
                    </p>
                  )}
                </div>

                {/* Contact buttons and provider details */}
                {(detailsOption.phone ||
                  detailsOption.phone2 ||
                  detailsOption.website ||
                  detailsOption.whatsapp ||
                  detailsOption.email ||
                  detailsOption.hours ||
                  (detailsOption.apps && detailsOption.apps.length > 0)) && (
                  <div className="rounded-xl border border-slate-200 bg-white p-3.5 text-xs space-y-1.5">
                    <ContactButtons option={detailsOption} includeSecondaryPhone />
                    {detailsOption.phone && (
                      <p className="text-slate-700">
                        <span className="font-semibold text-slate-600">Phone: </span>
                        {detailsOption.phone}
                        {detailsOption.phone2 ? ` / ${detailsOption.phone2}` : ''}
                        {detailsOption.phoneNote ? ` (${detailsOption.phoneNote})` : ''}
                      </p>
                    )}
                    {detailsOption.hours && (
                      <p className="text-slate-700">
                        <span className="font-semibold text-slate-600">Hours: </span>
                        {detailsOption.hours}
                      </p>
                    )}
                    {detailsOption.email && (
                      <p className="text-slate-700">
                        <span className="font-semibold text-slate-600">Email: </span>
                        {detailsOption.email}
                      </p>
                    )}
                    {detailsOption.apps && detailsOption.apps.length > 0 && (
                      <p className="text-slate-700">
                        <span className="font-semibold text-slate-600">Apps: </span>
                        {detailsOption.apps.join(', ')}
                      </p>
                    )}
                  </div>
                )}

                {/* How to do it (steps) */}
                <div>
                  <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                    How to do it
                  </p>
                  {detailsOption.steps.length > 0 ? (
                    <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-xs leading-relaxed text-slate-800">
                      {detailsOption.steps.map((s, idx) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ol>
                  ) : (
                    <p className="mt-1.5 text-xs text-slate-600">
                      Check the departure board or ask staff for current boarding details.
                    </p>
                  )}
                </div>

                {/* Directions */}
                <div>
                  <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                    Directions
                  </p>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-700">
                    {detailsOption.directions ||
                      'Follow airport signs from Arrivals; check the departure board or ask staff if unsure.'}
                  </p>
                </div>

                {/* Facts (list) */}
                {optionFacts.length > 0 && (
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      Facts
                    </p>
                    <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs leading-relaxed text-slate-800">
                      {optionFacts.map((fact, idx) => (
                        <li key={idx}>{fact}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Tips (up to 6 from option.tips) */}
                <div className="rounded-xl border border-teal-200 bg-teal-50/50 p-3.5">
                  <p className="flex items-center gap-1.5 text-xs font-bold text-[#0F766E]">
                    <Lightbulb className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Tips</span>
                  </p>
                  {optionTips.length > 0 ? (
                    <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs leading-relaxed text-slate-800">
                      {optionTips.map((tip, idx) => (
                        <li key={idx}>{tip}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1.5 text-xs text-slate-600">
                      No tips saved for this option yet.
                    </p>
                  )}
                </div>

                {/* Good to know (only if present) */}
                {hasGoodToKnow && (
                  <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs">
                    <p className="font-bold uppercase tracking-wide text-slate-500">
                      Good to know
                    </p>
                    {hasDropOff && (
                      <div className="flex justify-between gap-2">
                        <span className="font-semibold text-slate-600">Drop-off</span>
                        <span className="text-right text-slate-900">
                          {detailsOption.dropOffLocation}
                        </span>
                      </div>
                    )}
                    {detailsOption.differentDropOffNote && (
                      <div className="flex justify-between gap-2">
                        <span className="font-semibold text-slate-600">One-way drop-off</span>
                        <span className="text-right text-slate-900">
                          {detailsOption.differentDropOffNote}
                        </span>
                      </div>
                    )}
                    {hasInsurance && (
                      <div className="flex justify-between gap-2">
                        <span className="font-semibold text-slate-600">Insurance</span>
                        <span className="text-right text-slate-900">
                          {detailsOption.insuranceIncluded ? 'Included' : 'Basic cover at desk'}
                        </span>
                      </div>
                    )}
                    {hasHiddenFees && (
                      <div className="flex justify-between gap-2">
                        <span className="font-semibold text-slate-600 shrink-0">Hidden fees</span>
                        <span className="text-right text-slate-900">
                          {detailsOption.hiddenFees?.join(', ')}
                        </span>
                      </div>
                    )}
                    {nightSafetyNote && (
                      <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-amber-950">
                        <strong>Safety:</strong> {nightSafetyNote}
                      </p>
                    )}
                  </div>
                )}

                {/* Sources (collapsed by default, only if saved) */}
                {savedSources.length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1">
                    <button
                      type="button"
                      onClick={() => setShowDetailsSources((v) => !v)}
                      aria-expanded={showDetailsSources}
                      className="flex min-h-[44px] w-full items-center justify-between text-left text-xs font-bold uppercase tracking-wide text-slate-600 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
                    >
                      <span>Sources ({savedSources.length})</span>
                      {showDetailsSources ? (
                        <ChevronDown className="h-4 w-4 text-slate-500" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-slate-500" aria-hidden="true" />
                      )}
                    </button>
                    {showDetailsSources && (
                      <ul className="space-y-1 border-t border-slate-200 pt-2 pb-2">
                        {savedSources.map((src) => (
                          <li key={src.url}>
                            <a
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="break-all text-[11px] font-medium text-[#0F766E] underline hover:text-teal-800"
                            >
                              {src.title}
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {(detailsOption.isWalking || detailsOption.transitSubmode === 'walking') && (
                  <a
                    href={buildWalkingMapsUrl(plan, language)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl border border-[#0F766E] bg-teal-50 px-4 py-2 text-xs font-semibold text-[#0F766E] hover:bg-teal-100"
                  >
                    <MapPin className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Walking route in Google Maps</span>
                  </a>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handlePickAndShowNextSteps(detailsOption)}
                    aria-pressed={pickedRouteId === detailsOption.id}
                    className={`inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold ${
                      pickedRouteId === detailsOption.id
                        ? 'border border-[#0F766E] bg-teal-50 text-[#0F766E]'
                        : 'bg-[#0F766E] text-white hover:bg-teal-800'
                    }`}
                  >
                    {pickedRouteId === detailsOption.id && (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {pickedRouteId === detailsOption.id ? 'Picked' : 'Pick this route'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={closeDetails}
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                  >
                    Close
                  </button>
                </div>

                {/* Ask Porter about this option */}
                <div className="border-t border-slate-100 pt-3 space-y-2">
                  {(detailsAsking || detailsAnswer || detailsAskError) && (
                    <div
                      aria-live="polite"
                      className="max-h-[140px] overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-900"
                    >
                      {detailsAsking && (
                        <p className="text-slate-600">Checking your saved trip info…</p>
                      )}
                      {detailsAskError && (
                        <p className="text-amber-900">{detailsAskError}</p>
                      )}
                      {detailsAnswer && !detailsAsking && (
                        <div className="space-y-1.5">
                          <p>{detailsAnswer.text}</p>
                          <EngineBadge
                            engine={detailsAnswer.engine}
                            compact
                            offline={detailsAnswer.answeredOffline}
                          />
                          {(detailsAnswer.cloudFallbackNote ?? detailsAnswer.nanoCheckedNote) && (
                            <p className="text-[11px] text-slate-500">
                              {detailsAnswer.cloudFallbackNote ?? detailsAnswer.nanoCheckedNote}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {detailsVoiceError && (
                    <p className="text-[11px] font-medium text-amber-900" role="alert">
                      {detailsVoiceError}
                    </p>
                  )}

                  <form
                    onSubmit={(e) => void handleDetailsAskSubmit(e)}
                    className="flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={detailsQuestion}
                      onChange={(e) => setDetailsQuestion(e.target.value)}
                      placeholder="Ask Porter about this option…"
                      aria-label="Ask Porter about this option"
                      disabled={detailsAsking || !onAskAboutOption}
                      className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20 disabled:bg-slate-50"
                    />
                    <button
                      type="button"
                      onClick={handleDetailsMicToggle}
                      disabled={!isOnline || detailsAsking || !onAskAboutOption}
                      aria-label={
                        !isOnline
                          ? 'Needs a connection'
                          : detailsRecording
                            ? 'Tap to stop recording'
                            : 'Speak your question'
                      }
                      title={!isOnline ? 'Needs a connection' : 'Speak it'}
                      className={`inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-xl border transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
                        !isOnline
                          ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400'
                          : detailsRecording
                            ? 'border-red-300 bg-red-50 px-2 text-red-700'
                            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {detailsRecording ? (
                        <>
                          <span className="h-2 w-2 rounded-full bg-red-600 animate-pulse" aria-hidden="true" />
                          <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                        </>
                      ) : (
                        <Mic className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="submit"
                      disabled={detailsAsking || !detailsQuestion.trim() || !onAskAboutOption}
                      aria-label="Send question about this option"
                      className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-[#0F766E] text-white transition-colors hover:bg-teal-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
                    >
                      <Send className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </form>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </section>
  );
};
