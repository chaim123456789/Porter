import type {
  EstimateBasis,
  Price,
  RawFareInputs,
  RouteOption,
  TripBundle,
  TripPlan,
} from '../types';

export type VerifiedRouteKey = 'lhr-london' | 'hnd-tokyo' | 'bkk-bangkok';

export interface VerifiedRouteConfig {
  key: VerifiedRouteKey;
  label: string;
  airportIata: string;
  airportName: string;
  airportCountry: string;
  officialDomains: string[];
  searchQueryHint: string;
  options: RouteOption[];
}

export const SEED_TARIFF_DATE = '2026-11-01';

export const GENERAL_LONDON_GUIDE = {
  taxiVsUberVsPublic:
    'Public transport (Elizabeth line, Piccadilly line, Overground, buses) is usually cheapest (£1.75 bus to £13.90 Elizabeth line). Black Cabs use the official TfL meter from airport ranks and are wheelchair-accessible with Knowledge-trained drivers, though pricier. Uber, Bolt, and licensed minicabs give app/booked fare ranges and pick up at Heathrow short-stay car park bays.',
  blackCabVsUberVsBoltVsMinicab:
    'Black Cabs are licensed TfL Hackney Carriages hailed at the official signed rank outside Arrivals and run on a calibrated meter. Uber and Bolt are licensed private-hire apps picked up in designated terminal car park bays; fares vary by demand. Local minicabs must always be pre-booked via a TfL-licensed operator—never accept an unbooked driver inside Arrivals.',
  fakeTaxi:
    'Never get into a car with anyone approaching you inside Heathrow Arrivals offering a "taxi", "Uber", or fixed-price ride. Genuine Black Cabs wait only at the signed outside taxi rank, and Uber/Bolt/minicabs only pick up from your app-confirmed bay or pre-booked company desk.',
  missedStop:
    'Stay calm and stay inside the station. Step off at the very next staffed station stop, check the platform sign or ask a TfL staff member in a high-vis vest, cross to the opposite platform, and ride back—your contactless or Oyster fare caps automatically.',
  hotelChanged:
    'If your hotel changes after landing, stay in a well-lit station concourse or terminal hall, update your hotel destination in Porter while online to refresh your bundle once, or ask the hotel front desk / licensed minicab office to redirect from the nearest Elizabeth line or Underground hub.',
  flightDelayed:
    'Your Oyster or contactless card works on any Elizabeth line or Piccadilly train without changing tickets. If landing past midnight when trains stop, take the N9 night bus from Heathrow Central Bus Station or go straight to the staffed Black Cab rank.',
  phoneDies:
    'Before leaving the terminal, screenshot or write down your hotel name, street address, and phone number. Heathrow Terminals have free charging points in Arrivals, and you can tap any contactless bank card on TfL transit or show your written hotel address to a Black Cab driver.',
  oysterContactless:
    'Tap the same contactless bank card, phone, or Oyster card in and out at yellow readers on the Tube, Elizabeth line, Overground, and once on boarding buses. Daily TfL price capping stops extra charges after several rides, and children under 11 travel free with a paying adult on TfL trains and buses.',
  nightBuses:
    'When trains close overnight (roughly 00:00–05:00 weekdays), the N9 TfL night bus runs from Heathrow Central Bus Station and Terminal 5 toward Hammersmith, Kensington, and Trafalgar Square for £1.75 per hopper fare.',
} as const;

export function isLateNightIso(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const match = iso.match(/T(\d{2}):(\d{2})/);
  if (!match) return false;
  const hour = Number(match[1]);
  return Number.isFinite(hour) && (hour >= 22 || hour < 6);
}

export function roundFareNumber(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value < 20) {
    return Math.round(value * 10) / 10;
  }
  return Math.round(value);
}

/**
 * Deterministic fare calculation owned strictly by app code:
 * Base + (Distance * Rate) + (Time * Rate) + Fees, adjusted by nightMultiplier when late.
 */
export function calculateFareFromInputs(
  inputs: RawFareInputs,
  options?: {
    currency?: string;
    isNight?: boolean;
    isRangeApp?: boolean;
    basis?: EstimateBasis;
    source?: string;
    verifiedOn?: string;
    note?: string;
  }
): Price {
  const base = Number.isFinite(inputs.base) ? Math.max(0, inputs.base) : 0;
  const perMile = Number.isFinite(inputs.perMile) ? Math.max(0, inputs.perMile) : 0;
  const perMinute = Number.isFinite(inputs.perMinute) ? Math.max(0, inputs.perMinute) : 0;
  const fees = Number.isFinite(inputs.fees) ? Math.max(0, inputs.fees) : 0;
  const distanceMiles = Number.isFinite(inputs.distanceMiles) ? Math.max(0, inputs.distanceMiles) : 0;
  const durationMin = Number.isFinite(inputs.durationMin) ? Math.max(0, inputs.durationMin) : 0;
  const nightMult =
    options?.isNight && Number.isFinite(inputs.nightMultiplier) && inputs.nightMultiplier > 1
      ? inputs.nightMultiplier
      : 1;

  const subtotal = base + distanceMiles * perMile + durationMin * perMinute + fees;
  const total = subtotal * nightMult;
  if (!Number.isFinite(total) || total <= 0) {
    return null;
  }

  const forceRange = Boolean(options?.isRangeApp || inputs.isRangeApp);
  const isVariableRate = forceRange || perMile > 0 || perMinute > 0;
  const currency = (options?.currency || 'GBP').trim().toUpperCase();
  const basis: EstimateBasis = options?.basis ?? 'typical_rates';

  let min: number;
  let max: number;
  if (isVariableRate) {
    min = Math.max(1, roundFareNumber(total * 0.9));
    max = Math.max(min + 2, roundFareNumber(total * 1.25));
  } else {
    const fixed = Math.max(0.5, roundFareNumber(total));
    min = fixed;
    max = fixed;
  }

  return {
    min,
    max,
    currency,
    status: basis === 'grounded' ? 'verified' : 'unverified',
    ...(options?.source ? { source: options.source } : {}),
    verifiedOn: options?.verifiedOn ?? SEED_TARIFF_DATE,
    basis,
    ...(options?.note ? { note: options.note } : {}),
  };
}

export function getCurrencySymbol(currency: string): string {
  switch (currency.toUpperCase()) {
    case 'GBP':
      return '£';
    case 'USD':
      return '$';
    case 'EUR':
      return '€';
    case 'JPY':
      return '¥';
    case 'THB':
      return '฿';
    default:
      return `${currency.toUpperCase()} `;
  }
}

export const VERIFIED_ROUTES: Record<VerifiedRouteKey, VerifiedRouteConfig> = {
  'lhr-london': {
    key: 'lhr-london',
    label: 'Heathrow to Central London',
    airportIata: 'LHR',
    airportName: 'London Heathrow Airport',
    airportCountry: 'United Kingdom',
    officialDomains: [
      'tfl.gov.uk',
      'heathrowexpress.com',
      'heathrow.com',
      'nationalexpress.com',
    ],
    searchQueryHint:
      'Heathrow Airport to Central London Elizabeth line Underground TfL fare, Heathrow Express fare, London Black Cab / minicab fare range, and Heathrow car rental daily rate',
    options: [
      {
        id: 'lhr-public',
        mode: 'public',
        transitSubmode: 'elizabeth_line',
        title: 'Elizabeth line or Piccadilly line',
        steps: [
          'Follow purple "Heathrow Rail" or blue "Underground" signs inside Arrivals.',
          'Tap a contactless bank card or Oyster card at the ticket gates and ride directly to Central London.',
        ],
        stops: ['Heathrow Terminals 2 & 3 / 4 / 5', 'Paddington / Central London'],
        durationMin: { min: 27, max: 55 },
        price: null,
        transfers: 0,
        walkMinutes: 8,
        hiddenFees: ['Peak vs off-peak fares apply on TfL services; Heathrow Express costs extra unless booked ahead'],
        insuranceIncluded: null,
        scamWarning: null,
        backup: ['Take the Piccadilly line Underground if Elizabeth line is disrupted, or use the official black cab rank.'],
      },
      {
        id: 'lhr-taxi',
        mode: 'taxi',
        transitSubmode: 'black_cab',
        title: 'London Black Cab (Official Rank)',
        steps: [
          'Exit Arrivals following yellow "Taxi" signs to the staffed official rank outside the terminal.',
          'Give the driver your hotel address; fares run strictly on the official meter.',
        ],
        stops: ['Heathrow Official Taxi Rank', 'Your hotel door'],
        durationMin: { min: 45, max: 75 },
        price: null,
        transfers: 0,
        walkMinutes: 2,
        hiddenFees: ['Airport drop-off / rank pickup surcharge and luggage or late-night tariff may apply on the meter'],
        insuranceIncluded: null,
        scamWarning: 'Ignore anyone approaching you inside Arrivals offering a taxi or minicab. Only use the signed rank outside.',
        backup: ['Take the Elizabeth line from Heathrow Rail to Paddington and walk or take a short cab from the station rank.'],
      },
      {
        id: 'lhr-rental',
        mode: 'rental',
        transitSubmode: 'rental',
        title: 'Airport Car Rental (Heathrow)',
        steps: [
          'Follow "Car Rental" shuttle signs in Arrivals to the rental village.',
          'Check Central London Congestion Charge and hotel parking before driving into central streets.',
        ],
        stops: ['Heathrow Rental Village', 'Your hotel'],
        durationMin: { min: 50, max: 85 },
        price: null,
        transfers: 1,
        walkMinutes: 10,
        hiddenFees: [
          'London Congestion Charge and ULEZ rules may apply',
          'Central London hotel parking fees and security deposit',
          'Fuel policy and cross-city tolls',
        ],
        insuranceIncluded: false,
        scamWarning: 'Inspect the vehicle and photograph existing marks before leaving the Heathrow rental bay.',
        backup: ['If Central London driving or parking is too costly, take the Elizabeth line instead.'],
      },
    ],
  },
  'hnd-tokyo': {
    key: 'hnd-tokyo',
    label: 'Haneda to Central Tokyo',
    airportIata: 'HND',
    airportName: 'Tokyo Haneda Airport',
    airportCountry: 'Japan',
    officialDomains: [
      'tokyo-monorail.co.jp',
      'keikyu.co.jp',
      'tokyo-haneda.com',
      'limousinebus.co.jp',
      'jreast.co.jp',
    ],
    searchQueryHint:
      'Tokyo Haneda Airport to Central Tokyo Tokyo Monorail fare, Keikyu Line fare, fixed-fare Haneda taxi to central Tokyo, and Haneda car rental daily rate',
    options: [
      {
        id: 'hnd-public',
        mode: 'public',
        transitSubmode: 'rail',
        title: 'Tokyo Monorail or Keikyu Line',
        steps: [
          'Follow "Monorail" or "Keikyu Line" signs right outside the International Arrivals lobby.',
          'Buy a ticket at the machine or tap a Suica/PASMO card to Hamamatsucho or Shinagawa.',
        ],
        stops: ['Haneda Terminal', 'Hamamatsucho / Shinagawa', 'Central Tokyo'],
        durationMin: { min: 20, max: 35 },
        price: null,
        transfers: 1,
        walkMinutes: 7,
        hiddenFees: ['IC card deposit if buying a new physical transit card at the machine'],
        insuranceIncluded: null,
        scamWarning: null,
        backup: ['Take the Airport Limousine Bus from the ground-floor bus counter if rail has stopped for the night.'],
      },
      {
        id: 'hnd-taxi',
        mode: 'taxi',
        transitSubmode: 'black_cab',
        title: 'Fixed-Fare Haneda Taxi (Rank)',
        steps: [
          'Follow "Taxi" signs outside Terminal Arrivals to the official fixed-fare boarding lane for your Tokyo ward.',
          'Confirm fixed-fare zone with the dispatcher or driver before departing.',
        ],
        stops: ['Haneda Official Taxi Stand', 'Your hotel door'],
        durationMin: { min: 25, max: 45 },
        price: null,
        transfers: 0,
        walkMinutes: 2,
        hiddenFees: ['Expressway toll and late-night surcharge (22:00–05:00) are added to the fixed fare'],
        insuranceIncluded: null,
        scamWarning: 'Use only the official marked taxi queues outside Arrivals; avoid unlicensed ride offers.',
        backup: ['Take the Tokyo Monorail to Hamamatsucho or the Keikyu Line to Shinagawa.'],
      },
      {
        id: 'hnd-rental',
        mode: 'rental',
        transitSubmode: 'rental',
        title: 'Airport Car Rental (Haneda)',
        steps: [
          'Visit the car rental counter in the Arrivals lobby to check in and take the bay transfer.',
          'Confirm ETC toll card availability and International Driving Permit validity before pickup.',
        ],
        stops: ['Haneda Rental Counter', 'Your hotel'],
        durationMin: { min: 30, max: 55 },
        price: null,
        transfers: 1,
        walkMinutes: 8,
        hiddenFees: [
          'Shuto Expressway tolls and ETC card rental',
          'Tokyo hotel overnight parking fees',
          'International Driving Permit required at pickup',
        ],
        insuranceIncluded: false,
        scamWarning: 'Confirm whether CDW/NOC waiver coverage is included in the counter quote before signing.',
        backup: ['Take the Tokyo Monorail or fixed-fare taxi if your hotel lacks parking.'],
      },
    ],
  },
  'bkk-bangkok': {
    key: 'bkk-bangkok',
    label: 'Suvarnabhumi to Central Bangkok',
    airportIata: 'BKK',
    airportName: 'Suvarnabhumi Airport',
    airportCountry: 'Thailand',
    officialDomains: [
      'bangkokairportrail.com',
      'srtet.co.th',
      'suvarnabhumiairport.com',
      'airportthai.co.th',
    ],
    searchQueryHint:
      'Suvarnabhumi Airport Bangkok Airport Rail Link fare to Phaya Thai, Level 1 public metered taxi surcharge and fare to central Bangkok, and Suvarnabhumi car rental rate',
    options: [
      {
        id: 'bkk-public',
        mode: 'public',
        transitSubmode: 'rail',
        title: 'Airport Rail Link (City Line)',
        steps: [
          'Take the escalator or lift down to Level B1 following "Airport Rail Link" signs.',
          'Buy a token at the counter or machine to Makkasan (MRT) or Phaya Thai (BTS Skytrain).',
        ],
        stops: ['Suvarnabhumi B1', 'Makkasan / Phaya Thai', 'Central Bangkok'],
        durationMin: { min: 26, max: 45 },
        price: null,
        transfers: 1,
        walkMinutes: 8,
        hiddenFees: ['Separate BTS Skytrain or MRT ticket required after transferring in Central Bangkok'],
        insuranceIncluded: null,
        scamWarning: null,
        backup: ['Use the official Level 1 metered public taxi queue if arriving after Airport Rail Link operating hours.'],
      },
      {
        id: 'bkk-taxi',
        mode: 'taxi',
        transitSubmode: 'black_cab',
        title: 'Level 1 Public Metered Taxi',
        steps: [
          'Go down to Level 1 outside Gate 4 or Gate 7 and take a numbered ticket from the automatic taxi kiosk.',
          'Keep the printed ticket slip and make sure the driver turns the meter on.',
        ],
        stops: ['Suvarnabhumi Level 1 Taxi Queue', 'Your hotel door'],
        durationMin: { min: 35, max: 75 },
        price: null,
        transfers: 0,
        walkMinutes: 3,
        hiddenFees: ['Official airport pickup surcharge and expressway highway tolls paid directly in cash'],
        insuranceIncluded: null,
        scamWarning: 'Ignore touts on Level 2 Arrivals offering "limousine" or fixed-price taxis. Go to Level 1 metered queue and insist on the meter.',
        backup: ['Take the Airport Rail Link on Level B1 to avoid Bangkok highway traffic.'],
      },
      {
        id: 'bkk-rental',
        mode: 'rental',
        transitSubmode: 'rental',
        title: 'Airport Car Rental (Suvarnabhumi)',
        steps: [
          'Go to the licensed car rental counters inside the Level 2 Arrivals hall between Gates 7 and 8.',
          'Verify deposit hold and Bangkok toll/parking access with your hotel before driving.',
        ],
        stops: ['Suvarnabhumi Arrivals Rental Desk', 'Your hotel'],
        durationMin: { min: 45, max: 90 },
        price: null,
        transfers: 0,
        walkMinutes: 6,
        hiddenFees: [
          'Expressway tolls and credit card security deposit',
          'International Driving Permit required alongside home license',
          'Bangkok peak traffic delays',
        ],
        insuranceIncluded: false,
        scamWarning: 'Only rent from counters inside Level 2 Arrivals and inspect the vehicle condition report.',
        backup: ['Take the Airport Rail Link or Level 1 metered taxi instead of driving in central Bangkok traffic.'],
      },
    ],
  },
};

export function matchVerifiedRoute(plan: TripPlan): VerifiedRouteKey | null {
  const iata = (plan.airport.iata ?? '').toUpperCase().trim();
  const haystack = [
    plan.airport.name ?? '',
    plan.airport.country ?? '',
    plan.hotel.name ?? '',
    plan.hotel.address ?? '',
    plan.flight.number ?? '',
  ]
    .join(' ')
    .toLowerCase();

  if (
    iata === 'LHR' ||
    haystack.includes('heathrow') ||
    /\blondon\b/.test(haystack) ||
    /\b(tw6|w8|sw1|sw7|wc1|wc2|ec1|ec2|w1[a-z]?|bath road|kensington)\b/.test(haystack)
  ) {
    return 'lhr-london';
  }
  if (iata === 'HND' || haystack.includes('haneda') || /\btokyo\b/.test(haystack)) {
    return 'hnd-tokyo';
  }
  if (
    iata === 'BKK' ||
    haystack.includes('suvarnabhumi') ||
    /\bbangkok\b/.test(haystack)
  ) {
    return 'bkk-bangkok';
  }
  return null;
}

export function buildBestEffortOptions(plan: TripPlan): RouteOption[] {
  const airportLabel = plan.airport.name || plan.airport.iata || 'the airport';
  const hotelLabel = plan.hotel.name || plan.hotel.address || 'your hotel';
  const isNight = isLateNightIso(plan.flight.landingLocalISO);

  const railFare: RawFareInputs = {
    base: 10,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 12,
    durationMin: 38,
  };
  const busFare: RawFareInputs = {
    base: 4,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 12,
    durationMin: 55,
  };
  const cabFare: RawFareInputs = {
    base: 5,
    perMile: 2.8,
    perMinute: 0.3,
    fees: 3,
    nightMultiplier: 1.15,
    distanceMiles: 13,
    durationMin: 35,
    isRangeApp: true,
  };
  const appCabFare: RawFareInputs = {
    base: 4,
    perMile: 2.2,
    perMinute: 0.25,
    fees: 3,
    nightMultiplier: 1.2,
    distanceMiles: 13,
    durationMin: 35,
    isRangeApp: true,
  };
  const rentalFare: RawFareInputs = {
    base: 48,
    perMile: 0,
    perMinute: 0,
    fees: 8,
    nightMultiplier: 1,
    distanceMiles: 13,
    durationMin: 40,
  };

  return [
    {
      id: 'best-effort-rail',
      mode: 'public',
      transitSubmode: 'rail',
      title: 'Airport Express / Rail',
      steps: [
        `Follow rail signs inside ${airportLabel} Arrivals.`,
        `Ride to the central station closest to ${hotelLabel} and walk 6 min.`,
      ],
      stops: [airportLabel, hotelLabel],
      durationMin: { min: 30, max: 45 },
      price: calculateFareFromInputs(railFare, {
        currency: 'USD',
        isNight,
        basis: 'typical_rates',
        note: 'Based on typical rates.',
      }),
      transfers: 1,
      walkMinutes: 6,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: [`Use the official taxi rank outside ${airportLabel} Arrivals.`],
      recommended: !isNight,
      recommendedReason: 'Fastest airport rail connection',
      verified: true,
      estimateBasis: 'typical_rates',
      estimateNote: 'Based on typical rates.',
      nightSafe: !isNight,
      directions: `Board airport rail inside ${airportLabel} Arrivals and exit near ${hotelLabel}.`,
      rawFareInputs: railFare,
    },
    {
      id: 'best-effort-bus',
      mode: 'public',
      transitSubmode: 'bus',
      title: 'Airport Express Bus',
      steps: [
        `Walk to ${airportLabel} bus bays outside Arrivals -> Direct coach 45 min -> Walk 5 min.`,
      ],
      stops: [airportLabel, hotelLabel],
      durationMin: { min: 45, max: 65 },
      price: calculateFareFromInputs(busFare, {
        currency: 'USD',
        isNight,
        basis: 'typical_rates',
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 5,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: [`Take a licensed airport cab if buses have finished for the night.`],
      recommended: false,
      verified: true,
      estimateBasis: 'typical_rates',
      estimateNote: 'Based on typical rates.',
      nightSafe: true,
      directions: `Follow bus signs outside ${airportLabel} Arrivals.`,
      rawFareInputs: busFare,
    },
    {
      id: 'best-effort-taxi',
      mode: 'taxi',
      transitSubmode: 'black_cab',
      title: 'Licensed Airport Taxi Rank',
      steps: [
        `Walk outside ${airportLabel} Arrivals to the official signed taxi rank.`,
        `Give the driver ${hotelLabel} and confirm meter or fixed zone tariff.`,
      ],
      stops: [`${airportLabel} Taxi Rank`, hotelLabel],
      durationMin: { min: 30, max: 50 },
      price: calculateFareFromInputs(cabFare, {
        currency: 'USD',
        isNight,
        isRangeApp: true,
        basis: 'typical_rates',
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 2,
      hiddenFees: ['Airport pickup fee may apply'],
      insuranceIncluded: null,
      scamWarning: 'Avoid anyone soliciting rides inside Arrivals; board only at the signed queue.',
      backup: [`Ask the ${airportLabel} information desk for the official rail desk.`],
      recommended: isNight,
      verified: true,
      estimateBasis: 'typical_rates',
      estimateNote: 'Based on typical rates.',
      providerName: 'Official Taxi Rank',
      rawFareInputs: cabFare,
    },
    {
      id: 'best-effort-appcab',
      mode: 'taxi',
      transitSubmode: 'uber',
      title: 'App Cab / Local Minicab (Uber or licensed desk)',
      steps: [
        `Book via your ride app or licensed airport car desk and meet at the signed pickup bay.`,
      ],
      stops: [`${airportLabel} Pickup Bay`, hotelLabel],
      durationMin: { min: 30, max: 50 },
      price: calculateFareFromInputs(appCabFare, {
        currency: 'USD',
        isNight,
        isRangeApp: true,
        basis: 'typical_rates',
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 4,
      hiddenFees: ['Demand pricing may vary'],
      insuranceIncluded: null,
      scamWarning: 'Check driver plate and name in your app before getting in.',
      backup: [`Use the signed airport taxi rank.`],
      verified: true,
      estimateBasis: 'typical_rates',
      estimateNote: 'Based on typical rates.',
      providerName: 'Uber / Licensed Minicab',
      rawFareInputs: appCabFare,
    },
    {
      id: 'best-effort-rental',
      mode: 'rental',
      transitSubmode: 'rental',
      title: 'Airport Car Rental Desk',
      steps: [
        `Visit the licensed car rental counters in ${airportLabel} Arrivals.`,
        `Confirm local parking at ${hotelLabel} and insurance terms before signing.`,
      ],
      stops: [`${airportLabel} Rental Desk`, hotelLabel],
      durationMin: { min: 35, max: 55 },
      price: calculateFareFromInputs(rentalFare, {
        currency: 'USD',
        isNight,
        basis: 'typical_rates',
        note: 'Based on typical rates.',
      }),
      transfers: null,
      walkMinutes: null,
      hiddenFees: ['Deposit hold & fuel policy'],
      insuranceIncluded: false,
      scamWarning: 'Check fuel policy, deposit hold, and existing scratches before driving off.',
      backup: [`Use the official taxi rank if ${hotelLabel} does not offer guest parking.`],
      providerName: 'Airport Rental Village',
      dropOffLocation: `${airportLabel} / City return`,
      verified: true,
      estimateBasis: 'typical_rates',
      estimateNote: 'Based on typical rates.',
      rawFareInputs: rentalFare,
    },
  ];
}

export function buildHeathrowSeedBundle(
  plan: TripPlan,
  basis: EstimateBasis = 'seed_tariff',
  customNotice?: string | null
): TripBundle {
  const nowIso = new Date().toISOString();
  const isNight = isLateNightIso(plan.flight.landingLocalISO);
  const hotelLabel = plan.hotel.name || plan.hotel.address || 'your London hotel';
  const hotelLower = `${plan.hotel.name ?? ''} ${plan.hotel.address ?? ''}`.toLowerCase();
  const isTerminal4Hotel =
    hotelLower.includes('terminal 4') ||
    hotelLower.includes('t4') ||
    hotelLower.includes('tw6') ||
    hotelLower.includes('bath road') ||
    hotelLower.includes('premier inn london heathrow airport terminal 4') ||
    hotelLower.includes('hilton london heathrow airport');

  const basisNote =
    basis === 'seed_tariff'
      ? `Based on typical TfL/London rates as of ${SEED_TARIFF_DATE}.`
      : 'Based on typical rates.';

  const elizabethInputs: RawFareInputs = {
    base: 13.9,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 15,
    durationMin: 34,
  };
  const piccadillyInputs: RawFareInputs = {
    base: 5.8,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 15,
    durationMin: 49,
  };
  const overgroundInputs: RawFareInputs = {
    base: 5.8,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 14,
    durationMin: 56,
  };
  const busInputs: RawFareInputs = {
    base: 1.75,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 15,
    durationMin: 68,
  };
  const walkInputs: RawFareInputs = {
    base: 0,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 0.4,
    durationMin: 8,
  };
  const blackCabInputs: RawFareInputs = {
    base: 4.2,
    perMile: 4.1,
    perMinute: 0.35,
    fees: 5.2,
    nightMultiplier: 1.15,
    distanceMiles: isTerminal4Hotel ? 2 : 16,
    durationMin: isTerminal4Hotel ? 8 : 50,
    isRangeApp: true,
  };
  const uberInputs: RawFareInputs = {
    base: 3.5,
    perMile: 2.1,
    perMinute: 0.3,
    fees: 6.5,
    nightMultiplier: 1.2,
    distanceMiles: isTerminal4Hotel ? 2 : 16,
    durationMin: isTerminal4Hotel ? 8 : 50,
    isRangeApp: true,
  };
  const boltInputs: RawFareInputs = {
    base: 3.2,
    perMile: 1.95,
    perMinute: 0.28,
    fees: 6.5,
    nightMultiplier: 1.2,
    distanceMiles: isTerminal4Hotel ? 2 : 16,
    durationMin: isTerminal4Hotel ? 8 : 50,
    isRangeApp: true,
  };
  const minicabInputs: RawFareInputs = {
    base: 18,
    perMile: 2.0,
    perMinute: 0,
    fees: 6.0,
    nightMultiplier: 1.1,
    distanceMiles: isTerminal4Hotel ? 2 : 16,
    durationMin: isTerminal4Hotel ? 8 : 50,
    isRangeApp: true,
  };
  const enterpriseInputs: RawFareInputs = {
    base: 54,
    perMile: 0,
    perMinute: 0,
    fees: 15,
    nightMultiplier: 1,
    distanceMiles: 16,
    durationMin: 55,
  };
  const hertzInputs: RawFareInputs = {
    base: 46,
    perMile: 0,
    perMinute: 0,
    fees: 18,
    nightMultiplier: 1,
    distanceMiles: 16,
    durationMin: 55,
  };
  const avisInputs: RawFareInputs = {
    base: 58,
    perMile: 0,
    perMinute: 0,
    fees: 0,
    nightMultiplier: 1,
    distanceMiles: 16,
    durationMin: 55,
  };

  const publicOptions: RouteOption[] = [];

  if (isTerminal4Hotel) {
    publicOptions.push({
      id: 'lhr-walk-t4',
      mode: 'public',
      transitSubmode: 'walking',
      isWalking: true,
      title: 'If you land at Terminal 4: Covered Link Walkway',
      steps: [
        'If you land at Terminal 4: Exit Arrivals and follow covered bridge signs 8 min walk to the hotel entrance.',
      ],
      stops: ['Heathrow Terminal 4 Arrivals', hotelLabel],
      durationMin: { min: 6, max: 10 },
      price: {
        min: 0,
        max: 0,
        currency: 'GBP',
        status: 'unverified',
        verifiedOn: SEED_TARIFF_DATE,
        basis,
        note: 'Free covered walkway (if arriving at Terminal 4)',
      },
      transfers: 0,
      walkMinutes: 8,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: ['Take local TfL bus 482/490 one stop if carrying heavy luggage.'],
      recommended: true,
      recommendedReason: 'If you land at Terminal 4: direct covered walkway with zero cost',
      verified: true,
      estimateBasis: basis,
      estimateNote: 'Free covered link walkway (Terminal 4 arrivals)',
      nightSafe: true,
      directions: `If you land at Terminal 4: follow covered pedestrian link-bridge signs inside Heathrow Terminal 4 directly to ${hotelLabel}.`,
      rawFareInputs: walkInputs,
    });
  }

  publicOptions.push(
    {
      id: 'lhr-elizabeth',
      mode: 'public',
      transitSubmode: 'elizabeth_line',
      title: 'Elizabeth line',
      steps: [
        isTerminal4Hotel
          ? 'If you land at Terminal 4: take Heathrow Terminal 4 Rail 1 stop toward Heathrow Central (6 min) or transfer via hotel shuttle.'
          : `Elizabeth line from Heathrow, 32 min -> Central London interchange -> Walk 6 min to ${hotelLabel}.`,
      ],
      stops: ['Heathrow Terminals 2&3 / 4 / 5', 'Paddington / Bond Street / Tottenham Court Rd'],
      durationMin: isTerminal4Hotel ? { min: 10, max: 15 } : { min: 28, max: 38 },
      price: calculateFareFromInputs(
        isTerminal4Hotel ? { ...elizabethInputs, base: 5.8 } : elizabethInputs,
        {
          currency: 'GBP',
          isNight,
          basis,
          verifiedOn: SEED_TARIFF_DATE,
          note: basisNote,
        }
      ),
      transfers: 0,
      walkMinutes: 6,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: ['Take the Piccadilly line Underground if Elizabeth line is delayed.'],
      recommended: !isTerminal4Hotel && !isNight,
      recommendedReason: 'Fastest direct rail into Central London with step-free stations and wide aisles',
      verified: true,
      verifiedBadge: 'TfL Licensed',
      estimateBasis: basis,
      estimateNote: basisNote,
      nightSafe: !isNight,
      directions:
        'Follow purple Heathrow Rail signs in Arrivals and tap a contactless card or Oyster at the gates.',
      tips: [
        'Tap credit card or phone at the purple gate, no paper ticket needed.',
        'Trains depart every 5–15 min with wide luggage space and step-free access.',
      ],
      rawFareInputs: elizabethInputs,
    },
    {
      id: 'lhr-piccadilly',
      mode: 'public',
      transitSubmode: 'underground',
      title: 'Piccadilly line (Underground)',
      steps: [
        isTerminal4Hotel
          ? 'If you land at Terminal 4: take Piccadilly line (8 min) toward Heathrow Central -> Walk 5 min.'
          : `Piccadilly line from Heathrow, 48 min -> Central London station -> Walk 6 min to ${hotelLabel}.`,
      ],
      stops: ['Heathrow Terminals', 'Hammersmith', 'Green Park / Piccadilly Circus'],
      durationMin: isTerminal4Hotel ? { min: 12, max: 18 } : { min: 45, max: 56 },
      price: calculateFareFromInputs(piccadillyInputs, {
        currency: 'GBP',
        isNight,
        basis,
        verifiedOn: SEED_TARIFF_DATE,
        note: basisNote,
      }),
      transfers: 0,
      walkMinutes: 6,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: ['Switch to Elizabeth line at Heathrow Central rail station.'],
      recommended: !isTerminal4Hotel && !isNight,
      recommendedReason: 'Lowest-cost rail route with frequent trains and weekend Night Tube',
      verified: true,
      verifiedBadge: 'TfL Licensed',
      estimateBasis: basis,
      estimateNote: basisNote,
      nightSafe: true,
      directions:
        'Follow blue Underground roundel signs from Arrivals; tap contactless or Oyster at the gate.',
      tips: [
        'Lowest rail fare from Heathrow; tap contactless at the barrier.',
        'Board at the terminal end of the platform for extra suitcase space.',
      ],
      rawFareInputs: piccadillyInputs,
    },
    {
      id: 'lhr-overground',
      mode: 'public',
      transitSubmode: 'overground',
      title: 'Underground + London Overground',
      steps: [
        `Piccadilly / Elizabeth line to Ealing Broadway or Acton Central (24 min) -> Change -> London Overground 22 min -> Walk 6 min to ${hotelLabel}.`,
      ],
      stops: ['Heathrow', 'Ealing Broadway / Acton', 'London Overground'],
      durationMin: { min: 48, max: 64 },
      price: calculateFareFromInputs(overgroundInputs, {
        currency: 'GBP',
        isNight,
        basis,
        verifiedOn: SEED_TARIFF_DATE,
        note: basisNote,
      }),
      transfers: 1,
      walkMinutes: 7,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: ['Stay on Piccadilly line or Elizabeth line into Central London.'],
      recommended: false,
      verified: true,
      verifiedBadge: 'TfL Licensed',
      estimateBasis: basis,
      estimateNote: basisNote,
      nightSafe: false,
      directions: 'Change at Ealing Broadway or Acton onto London Overground (Mildmay / Windrush lines).',
      rawFareInputs: overgroundInputs,
    },
    {
      id: 'lhr-bus',
      mode: 'public',
      transitSubmode: 'bus',
      title: isNight ? 'TfL Night Bus N9' : 'TfL Local / N9 Night Bus',
      steps: [
        isTerminal4Hotel
          ? 'If you land at Terminal 4: take Bus 482 / 490 outside Arrivals -> 6 min -> Walk 3 min to hotel.'
          : `Bus N9 / TfL Bus from Heathrow Central Bus Station, 65 min -> Central London stop -> Walk 5 min to ${hotelLabel}.`,
      ],
      stops: ['Heathrow Central Bus Station / Terminal stops', 'Hounslow / Hammersmith', 'Trafalgar Square'],
      durationMin: isTerminal4Hotel ? { min: 8, max: 14 } : { min: 60, max: 80 },
      price: calculateFareFromInputs(busInputs, {
        currency: 'GBP',
        isNight,
        basis,
        verifiedOn: SEED_TARIFF_DATE,
        note: basisNote,
      }),
      transfers: 0,
      walkMinutes: 5,
      hiddenFees: null,
      insuranceIncluded: null,
      scamWarning: null,
      backup: ['Use the official Black Cab rank if carrying multiple large suitcases late at night.'],
      recommended: isNight,
      recommendedReason: isNight ? 'Runs hourly overnight when rail services pause' : undefined,
      verified: true,
      verifiedBadge: 'TfL Licensed',
      estimateBasis: basis,
      estimateNote: basisNote,
      nightSafe: true,
      directions:
        'Tap a contactless bank card or Oyster on the yellow card reader beside the bus driver (no cash accepted).',
      tips: [
        'Cash is not accepted on London buses — tap card or phone once when boarding.',
        'Free Hopper fare lets you switch buses within 60 minutes.',
      ],
      rawFareInputs: busInputs,
    }
  );

  const cabOptions: RouteOption[] = [
    {
      id: 'lhr-black-cab',
      mode: 'taxi',
      transitSubmode: 'black_cab',
      providerName: 'Official London Black Cab',
      title: 'London Black Cab (Signed Rank)',
      steps: [
        'Follow yellow Taxi signs outside Arrivals to the staffed official rank.',
        `Give the driver ${hotelLabel}; metered fare runs on TfL Tariff.`,
      ],
      stops: ['Heathrow Official Taxi Rank', hotelLabel],
      durationMin: isTerminal4Hotel ? { min: 6, max: 12 } : { min: 45, max: 70 },
      price: calculateFareFromInputs(blackCabInputs, {
        currency: 'GBP',
        isNight,
        isRangeApp: true,
        basis,
        verifiedOn: SEED_TARIFF_DATE,
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 2,
      hiddenFees: ['Heathrow airport rank pickup charge included in meter start'],
      insuranceIncluded: null,
      scamWarning: 'Ignore drivers soliciting inside Arrivals; only board at the outside signed rank.',
      backup: ['Pre-book a licensed local minicab or open Uber/Bolt from the car park pickup bay.'],
      recommended: isNight,
      verified: true,
      verifiedBadge: null,
      estimateBasis: basis,
      estimateNote: 'Based on typical rates.',
      nightSafe: true,
      tips: [
        'Follow yellow Taxi signs outside Arrivals; ignore anyone offering rides indoors.',
        'All licensed Black Cabs accept contactless cards and run on TfL official meter.',
      ],
      rawFareInputs: blackCabInputs,
    },
    {
      id: 'lhr-uber',
      mode: 'taxi',
      transitSubmode: 'uber',
      providerName: 'Uber',
      title: 'Uber (Short-Stay Car Park Pickup)',
      steps: [
        'Order inside the Uber app after clearing customs and walk to the signed Ride-App pickup bay in the Short-Stay Car Park.',
      ],
      stops: ['Heathrow Ride-App Pickup Bay', hotelLabel],
      durationMin: isTerminal4Hotel ? { min: 7, max: 14 } : { min: 45, max: 75 },
      price: calculateFareFromInputs(uberInputs, {
        currency: 'GBP',
        isNight,
        isRangeApp: true,
        basis,
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 5,
      hiddenFees: ['Terminal forecourt pickup fee included in app estimate; surge applies at peak times'],
      insuranceIncluded: null,
      scamWarning: 'Confirm licence plate and driver photo in your Uber app before entering.',
      backup: ['Take the official Black Cab rank right outside Arrivals.'],
      verified: true,
      verifiedBadge: null,
      estimateBasis: basis,
      estimateNote: 'Based on typical rates.',
      nightSafe: true,
      tips: [
        'Request only after you clear baggage reclaim so you avoid waiting charges.',
        'Match the registration plate in the Uber app at the Short-Stay Car Park bay.',
      ],
      rawFareInputs: uberInputs,
    },
    {
      id: 'lhr-bolt',
      mode: 'taxi',
      transitSubmode: 'bolt',
      providerName: 'Bolt',
      title: 'Bolt (Short-Stay Car Park Pickup)',
      steps: [
        'Request in the Bolt app after baggage reclaim and meet your driver at the Short-Stay Car Park bay.',
      ],
      stops: ['Heathrow Ride-App Pickup Bay', hotelLabel],
      durationMin: isTerminal4Hotel ? { min: 7, max: 14 } : { min: 45, max: 75 },
      price: calculateFareFromInputs(boltInputs, {
        currency: 'GBP',
        isNight,
        isRangeApp: true,
        basis,
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 5,
      hiddenFees: ['Terminal drop-off/pickup fee and surge multiplier may apply'],
      insuranceIncluded: null,
      scamWarning: 'Verify plate number in the Bolt app before loading bags.',
      backup: ['Switch to Uber or the official Black Cab rank outside Arrivals.'],
      verified: true,
      verifiedBadge: null,
      estimateBasis: basis,
      estimateNote: 'Based on typical rates.',
      nightSafe: true,
      tips: [
        'Compare Bolt and Uber fares side-by-side after baggage reclaim before confirming.',
        'Check your pin drops inside the designated Heathrow Ride-App bay.',
      ],
      rawFareInputs: boltInputs,
    },
    {
      id: 'lhr-minicab',
      mode: 'taxi',
      transitSubmode: 'minicab',
      providerName: 'Licensed Heathrow Minicab (Addison Lee / Local)',
      title: 'Pre-booked Local Minicab',
      steps: [
        'Pre-book online or via the arrivals minicab desk; meet your named driver in the designated arrivals meet zone.',
      ],
      stops: ['Heathrow Meet & Greet / Desk', hotelLabel],
      durationMin: isTerminal4Hotel ? { min: 7, max: 14 } : { min: 45, max: 70 },
      price: calculateFareFromInputs(minicabInputs, {
        currency: 'GBP',
        isNight,
        isRangeApp: true,
        basis,
        note: 'Based on typical rates.',
      }),
      transfers: 0,
      walkMinutes: 3,
      hiddenFees: ['Wait-time charge if flight delayed beyond free grace window; car park parking fee'],
      insuranceIncluded: null,
      scamWarning: 'Only ride in pre-booked licensed private hire vehicles.',
      backup: ['Board a Black Cab at the official signed rank outside Arrivals.'],
      verified: true,
      verifiedBadge: null,
      estimateBasis: basis,
      estimateNote: 'Based on typical rates.',
      nightSafe: true,
      tips: [
        'Enter your flight number when booking so the driver adjusts pickup if you land late.',
        'Confirm car park fee inclusion before confirming fixed price.',
      ],
      rawFareInputs: minicabInputs,
    },
  ];

  const rentalOptions: RouteOption[] = [
    {
      id: 'lhr-rental-enterprise',
      mode: 'rental',
      transitSubmode: 'rental',
      providerName: 'Enterprise Rent-A-Car',
      dropOffLocation: 'Heathrow Northern Perimeter / Central London branches',
      title: 'Enterprise Rent-A-Car (Heathrow)',
      steps: ['Take free shuttle from Arrivals to Heathrow Northern Perimeter Rd desk.'],
      stops: ['Heathrow Shuttle', 'Enterprise Desk', hotelLabel],
      durationMin: { min: 50, max: 80 },
      price: calculateFareFromInputs(enterpriseInputs, {
        currency: 'GBP',
        basis,
        note: basisNote,
      }),
      transfers: 1,
      walkMinutes: 8,
      hiddenFees: ['Congestion Charge (£15/day in Central London)', 'Hotel parking (£30–£55/night)'],
      insuranceIncluded: false,
      scamWarning: 'Check excess deposit before accepting keys.',
      backup: ['Take Elizabeth line if hotel has no parking.'],
      verified: true,
      estimateBasis: basis,
      estimateNote: basisNote,
      rawFareInputs: enterpriseInputs,
    },
    {
      id: 'lhr-rental-hertz',
      mode: 'rental',
      transitSubmode: 'rental',
      providerName: 'Hertz Heathrow',
      dropOffLocation: 'Heathrow T2/T3/T4/T5 return or Victoria branch',
      title: 'Hertz (Heathrow Airport)',
      steps: ['Follow Car Rental shuttle signs to Hertz Northern Perimeter hub.'],
      stops: ['Heathrow Shuttle', 'Hertz Desk', hotelLabel],
      durationMin: { min: 50, max: 85 },
      price: calculateFareFromInputs(hertzInputs, {
        currency: 'GBP',
        basis,
        note: basisNote,
      }),
      transfers: 1,
      walkMinutes: 8,
      hiddenFees: ['Young driver surcharge under 25', 'Fuel & Congestion Charge'],
      insuranceIncluded: false,
      scamWarning: 'Photograph bodywork before leaving the bay.',
      backup: ['Use Black Cab or Elizabeth line instead of city driving.'],
      verified: true,
      estimateBasis: basis,
      estimateNote: basisNote,
      rawFareInputs: hertzInputs,
    },
    {
      id: 'lhr-rental-avis',
      mode: 'rental',
      transitSubmode: 'rental',
      providerName: 'Avis Inclusive Cover',
      dropOffLocation: 'Heathrow Airport / Euston or Marble Arch',
      title: 'Avis (Heathrow — Zero-Excess Cover)',
      steps: ['Board the Avis Heathrow shuttle outside Arrivals.'],
      stops: ['Heathrow Shuttle', 'Avis Desk', hotelLabel],
      durationMin: { min: 50, max: 85 },
      price: calculateFareFromInputs(avisInputs, {
        currency: 'GBP',
        basis,
        note: basisNote,
      }),
      transfers: 1,
      walkMinutes: 8,
      hiddenFees: null,
      insuranceIncluded: true,
      scamWarning: 'Confirm Congestion Charge auto-pay status at desk.',
      backup: ['Take the Elizabeth line directly into Central London.'],
      verified: true,
      estimateBasis: basis,
      estimateNote: 'Zero-excess CDW included; no hidden counter fees',
      rawFareInputs: avisInputs,
    },
  ];

  const allOptions = [...publicOptions, ...cabOptions, ...rentalOptions];
  const cabSummary = cabOptions[0]?.price;
  const fallbackBanner =
    customNotice !== undefined
      ? customNotice
      : cabSummary
        ? `Using typical rates for this route — Estimated £${cabSummary.min}–£${cabSummary.max}`
        : null;

  return {
    tripId: plan.id,
    createdAt: plan.createdAt || nowIso,
    lastUpdated: nowIso,
    expiresAt: plan.expiresAt,
    currency: 'GBP',
    routeLabel: `Heathrow (LHR) to ${hotelLabel}`,
    hotelAreaNote: isTerminal4Hotel
      ? 'Hotels near Heathrow Terminal 4 and Bath Road are linked by local TfL buses; if you land at Terminal 4, a covered pedestrian link bridge also connects directly.'
      : 'Central London hotels around Westminster and Kensington are served by Elizabeth line, Piccadilly line, and 24-hour buses.',
    checkInNote:
      plan.hotel.lateArrivalPolicy ||
      plan.hotel.receptionNote ||
      '24-hour desk at most Heathrow/Central hotels; call ahead if arriving past midnight.',
    nightSafetyNote:
      'Stick to staffed Tube/rail stations, N9 night buses, pre-booked licensed minicabs, or the signed Heathrow Black Cab rank after 22:00.',
    estimateNotice: fallbackBanner,
    generationMode: basis,
    sources: [],
    options: allOptions,
    isSample: plan.isSample,
  };
}

export function buildSeedBundleForPlan(
  plan: TripPlan,
  basis: EstimateBasis = 'seed_tariff',
  customNotice?: string | null
): TripBundle {
  const matched = matchVerifiedRoute(plan);
  if (matched === 'lhr-london') {
    return buildHeathrowSeedBundle(plan, basis, customNotice);
  }

  const nowIso = new Date().toISOString();
  const options = buildBestEffortOptions(plan);
  const currency = matched === 'hnd-tokyo' ? 'JPY' : matched === 'bkk-bangkok' ? 'THB' : 'USD';
  const symbol = getCurrencySymbol(currency);

  const normalizedOptions = options.map((opt) => {
    if (!opt.rawFareInputs) return opt;
    const multiplier = currency === 'JPY' ? 160 : currency === 'THB' ? 35 : 1;
    const scaled: RawFareInputs = {
      ...opt.rawFareInputs,
      base: Math.round(opt.rawFareInputs.base * multiplier),
      perMile: Math.round(opt.rawFareInputs.perMile * multiplier * 10) / 10,
      perMinute: Math.round(opt.rawFareInputs.perMinute * multiplier * 10) / 10,
      fees: Math.round(opt.rawFareInputs.fees * multiplier),
    };
    return {
      ...opt,
      rawFareInputs: scaled,
      estimateBasis: basis,
      price: calculateFareFromInputs(scaled, {
        currency,
        isNight: isLateNightIso(plan.flight.landingLocalISO),
        isRangeApp: scaled.isRangeApp,
        basis,
        note: opt.mode === 'taxi' ? 'Based on typical rates.' : `Based on typical rates as of ${SEED_TARIFF_DATE}.`,
      }),
    };
  });

  const cabOpt = normalizedOptions.find((o) => o.mode === 'taxi');
  const defaultNotice = cabOpt?.price
    ? `Using typical rates for this route — Estimated ${symbol}${cabOpt.price.min}–${symbol}${cabOpt.price.max}`
    : null;

  return {
    tripId: plan.id,
    createdAt: plan.createdAt || nowIso,
    lastUpdated: nowIso,
    expiresAt: plan.expiresAt,
    currency,
    routeLabel: `${plan.airport.name || plan.airport.iata || 'Airport'} to ${plan.hotel.name || plan.hotel.address || 'Hotel'}`,
    hotelAreaNote: `${plan.hotel.name || 'Your hotel'} area transfers are available via airport rail, express bus, licensed taxi rank, and app cabs.`,
    checkInNote:
      plan.hotel.lateArrivalPolicy ||
      plan.hotel.receptionNote ||
      'Confirm late arrival directly with your hotel desk if landing after midnight.',
    nightSafetyNote:
      'Use official signed airport taxi queues or licensed ride apps outside Arrivals after dark; avoid terminal touts.',
    estimateNotice: customNotice !== undefined ? customNotice : defaultNotice,
    generationMode: basis,
    sources: [],
    options: normalizedOptions,
    isSample: plan.isSample,
  };
}

export function buildRoutesForPlan(basePlan: TripPlan): TripPlan {
  const matched = matchVerifiedRoute(basePlan);
  if (matched) {
    const cfg = VERIFIED_ROUTES[matched];
    return {
      ...basePlan,
      airport: {
        ...basePlan.airport,
        iata: basePlan.airport.iata || cfg.airportIata,
        name: basePlan.airport.name || cfg.airportName,
        country: basePlan.airport.country || cfg.airportCountry,
      },
      options: cfg.options.map((o) => ({
        ...o,
        steps: [...o.steps],
        stops: [...o.stops],
        backup: [...o.backup],
        hiddenFees: o.hiddenFees ? [...o.hiddenFees] : null,
      })),
      verifiedRoute: true,
    };
  }

  return {
    ...basePlan,
    options: buildBestEffortOptions(basePlan),
    verifiedRoute: false,
  };
}

export function buildSampleHeathrowPlan(): TripPlan {
  const now = new Date();
  const landingISO = new Date(now.getTime() + 12 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 16);
  const expiresAt = new Date(now.getTime() + 36 * 60 * 60 * 1000).toISOString();
  const cfg = VERIFIED_ROUTES['lhr-london'];

  const samplePlan: TripPlan = {
    id: `sample-lhr-${Date.now()}`,
    createdAt: now.toISOString(),
    lastUpdated: now.toISOString(),
    expiresAt,
    flight: {
      number: 'BA 106',
      landingLocalISO: landingISO,
    },
    airport: {
      iata: cfg.airportIata,
      name: cfg.airportName,
      country: cfg.airportCountry,
      lat: null,
      lon: null,
    },
    altAirports: [],
    hotel: {
      name: 'The Sanctuary House Hotel (Example)',
      address: '33 Tothill Street, Westminster, London SW1H 9LA',
      addressLocal: null,
      localLang: null,
      phone: null,
      entranceNote: 'Corner of Tothill Street near St James’s Park station',
      receptionNote: '24-hour front desk',
      lateArrivalPolicy: null,
      cancellationPolicy: null,
      lat: null,
      lon: null,
    },
    options: [],
    verifiedRoute: true,
    isSample: true,
  };

  const prebuiltBundle = buildHeathrowSeedBundle(samplePlan, 'seed_tariff', null);
  return {
    ...samplePlan,
    options: prebuiltBundle.options,
  };
}

/**
 * Two pre-built Heathrow Trip Bundles shipped inside the app for instant offline & demo reliability.
 */
export function getPrebuiltHeathrowBundle(
  plan: TripPlan,
  variant: 'westminster' | 'terminal4' = 'westminster'
): TripBundle {
  if (variant === 'terminal4') {
    const t4Plan: TripPlan = {
      ...plan,
      hotel: {
        ...plan.hotel,
        name: plan.hotel.name || 'Premier Inn London Heathrow Airport Terminal 4',
        address:
          plan.hotel.address ||
          'Sheffield Road, Heathrow Terminal 4, Hounslow TW6 3FJ',
      },
    };
    return buildHeathrowSeedBundle(t4Plan, 'seed_tariff', null);
  }
  return buildHeathrowSeedBundle(plan, 'seed_tariff', null);
}
