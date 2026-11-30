export type Mode = 'public' | 'taxi' | 'rental';

export type TransitSubmode =
  | 'underground'
  | 'overground'
  | 'elizabeth_line'
  | 'bus'
  | 'rail'
  | 'walking'
  | 'black_cab'
  | 'uber'
  | 'bolt'
  | 'minicab'
  | 'rental';

export type EstimateBasis = 'grounded' | 'typical_rates' | 'seed_tariff';

export interface RawFareInputs {
  base: number;
  perMile: number;
  perMinute: number;
  fees: number;
  nightMultiplier: number;
  distanceMiles: number;
  durationMin: number;
  isRangeApp?: boolean;
}

export type Price = {
  min: number;
  max: number | null;
  currency: string;
  status: 'verified' | 'unverified';
  source?: string;
  verifiedOn?: string;
  basis?: EstimateBasis;
  note?: string;
  researchStatus?: 'official' | 'estimate';
} | null;

export interface BundleAccommodation {
  name: string;
  address: string | null;
  phone: string | null;
  website: string | null;
  checkIn: string | null;
  earlyCheckIn: string | null;
  checkOut: string | null;
  lateCheckOut: string | null;
  reception: string | null;
  luggageStorage: string | null;
  cancellation: string | null;
  babyCot: string | null;
  nearby: string | null;
  medical: string | null;
  note: string | null;
  sourceUrls: string[];
}

export interface BundleGuideItem {
  topic: string;
  text: string;
}

export interface BundleFaqItem {
  q: string;
  a: string;
}

export type RouteOption = {
  id: string;
  mode: Mode;
  title: string;
  steps: string[];
  stops: string[];
  durationMin: { min: number; max: number } | null;
  price: Price;
  transfers: number | null;
  walkMinutes: number | null;
  hiddenFees: string[] | null;
  insuranceIncluded: boolean | null;
  scamWarning: string | null;
  backup: string[];
  transitSubmode?: TransitSubmode;
  submodeLabel?: string | null;
  isWalking?: boolean;
  recommended?: boolean;
  recommendedReason?: string | null;
  verified?: boolean;
  estimateBasis?: EstimateBasis;
  estimateNote?: string | null;
  nightSafe?: boolean | null;
  providerName?: string | null;
  dropOffLocation?: string | null;
  directions?: string | null;
  tips?: string[];
  verifiedBadge?: string | null;
  sourceUrl?: string | null;
  rawFareInputs?: RawFareInputs | null;
  phone?: string | null;
  phone2?: string | null;
  phoneNote?: string | null;
  whatsapp?: string | null;
  email?: string | null;
  website?: string | null;
  apps?: string[];
  hours?: string | null;
  closingMinutes?: number | null;
  facts?: string[];
  sourceUrls?: string[];
  priceStatus?: 'official' | 'estimate' | null;
  priceNote?: string | null;
  durationNote?: string | null;
  documentedLicensed?: boolean | null;
  pickupDocumented?: boolean | null;
  pickupWalkMinutes?: number | null;
  noHiddenFeesConfirmed?: boolean | null;
  differentDropOffFee?: number | null;
  differentDropOffNote?: string | null;
};

export interface BundleSource {
  title: string;
  url: string;
}

export interface TripBundle {
  tripId: string;
  createdAt: string;
  lastUpdated: string;
  expiresAt: string | null;
  currency: string;
  routeLabel: string;
  hotelAreaNote: string | null;
  checkInNote: string | null;
  nightSafetyNote: string | null;
  estimateNotice: string | null;
  generationMode: EstimateBasis;
  sources: BundleSource[];
  options: RouteOption[];
  isSample?: boolean;
  exampleId?: string;
  researchedOn?: string;
  travellerNote?: string | null;
  accommodation?: BundleAccommodation | null;
  cabCommonFacts?: string[];
  rentalCommonFacts?: string[];
  guide?: BundleGuideItem[];
  faq?: BundleFaqItem[];
}

export type AltAirport = {
  iata: string | null;
  name: string;
  distanceKm: number | null;
  note: string | null;
};

export type TripPlan = {
  id: string;
  createdAt: string;
  lastUpdated: string;
  expiresAt: string | null;
  flight: {
    number: string | null;
    landingLocalISO: string | null;
  };
  airport: {
    iata: string | null;
    name: string | null;
    country: string | null;
    lat: number | null;
    lon: number | null;
  };
  altAirports: AltAirport[];
  hotel: {
    name: string | null;
    address: string | null;
    addressLocal: string | null;
    localLang: string | null;
    phone: string | null;
    entranceNote: string | null;
    receptionNote: string | null;
    lateArrivalPolicy: string | null;
    cancellationPolicy: string | null;
    lat: number | null;
    lon: number | null;
  };
  options: RouteOption[];
  verifiedRoute: boolean;
  isSample: boolean;
};

export type EngineId = 'bundle' | 'nano' | 'cloud' | 'template';

export type NanoStatus = 'checking' | 'ready' | 'not ready';

export type ReplanOutput = {
  recommendation: string;
  reason: string;
  steps: string[];
  fallback: string;
  unknowns: string[];
};

export interface ExtractedBooking {
  flightNumber: string | null;
  bookingReference?: string | null;
  flightDate: string | null;
  hotelName: string | null;
  hotelAddress: string | null;
  hotelPhone: string | null;
  lateArrivalPolicy: string | null;
  cancellationPolicy: string | null;
  receptionNote: string | null;
  entranceNote: string | null;
}

export interface FlightLookupResult {
  found: boolean;
  airportIata: string | null;
  airportName: string | null;
  airportCountry: string | null;
  landingLocalISO: string | null;
}

export const SUPPORTED_LANGUAGES = [
  'English',
  'Japanese',
  'Thai',
  'French',
  'Spanish',
  'German',
  'Italian',
  'Portuguese',
  'Chinese',
] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
