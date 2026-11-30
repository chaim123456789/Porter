import type { ExtractedBooking } from '../types';

export interface ParsedInput {
  flightNumber: string | null;
  bookingReference: string | null;
  hotelName: string | null;
  hotelPhone: string | null;
  arrivalTime: string | null;
}

const NON_AIRLINE_PREFIXES = new Set([
  'am',
  'an',
  'as',
  'at',
  'be',
  'by',
  'do',
  'go',
  'he',
  'hi',
  'if',
  'in',
  'is',
  'it',
  'me',
  'my',
  'no',
  'of',
  'oh',
  'ok',
  'on',
  'or',
  'pm',
  'rd',
  'so',
  'st',
  'to',
  'up',
  'us',
  'we',
]);

function trimPunctuation(value: string): string {
  return value
    .replace(/^[\s,;:.\-–—"'()]+/, '')
    .replace(/[\s,;:.\-–—"]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPhoneMatch(text: string): { phone: string; start: number; end: number } | null {
  const phoneRegex = /(?:\+?\d[\d\s().-]{7,}\d)/g;
  let match: RegExpExecArray | null;
  while ((match = phoneRegex.exec(text)) !== null) {
    const raw = match[0].trim();
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 9 && digits.length <= 16) {
      return {
        phone: raw,
        start: match.index,
        end: match.index + match[0].length,
      };
    }
  }
  return null;
}

function extractFlightMatch(text: string): {
  flightNumber: string;
  start: number;
  end: number;
} | null {
  const flightRegex = /\b([A-Za-z]{2}|[A-Za-z]\d|\d[A-Za-z])([ -]?)(\d{1,4})\b/g;
  let match: RegExpExecArray | null;
  while ((match = flightRegex.exec(text)) !== null) {
    const code = match[1];
    const sep = match[2];
    const digits = match[3];
    const start = match.index;
    const end = start + match[0].length;

    // Avoid matching two-letter English words like "at 4", "in 2", "on 10" when separated
    if (sep.length > 0 && NON_AIRLINE_PREFIXES.has(code.toLowerCase())) {
      continue;
    }

    // Avoid matching UK outward postcode fragments like "TW6 2GA" or "SW1 9LA"
    const after = text.slice(end);
    if (/^\s+\d[A-Za-z]{2}\b/.test(after)) {
      continue;
    }

    return {
      flightNumber: `${code.toUpperCase()}${digits}`,
      start,
      end,
    };
  }
  return null;
}

function stripMatchedSpan(source: string, start: number, end: number): string {
  return `${source.slice(0, start)} ${source.slice(end)}`;
}

function extractBookingRefMatch(text: string): { ref: string; start: number; end: number } | null {
  const cueMatch = /\b(?:booking(?:\s+ref(?:erence)?|\s+number|\s+code)?|pnr|confirmation(?:\s+code|\s+number)?|ref)\s*(?:is|:|#|-)?\s*([A-Z0-9]{5,8})\b/i.exec(text);
  if (cueMatch && cueMatch[1]) {
    const val = cueMatch[1].toUpperCase();
    if (/[A-Z]/.test(val) && /\d/.test(val)) {
      return {
        ref: val,
        start: cueMatch.index,
        end: cueMatch.index + cueMatch[0].length,
      };
    }
  }
  const standalone = /\b([A-Z0-9]{6})\b/g;
  let m: RegExpExecArray | null;
  while ((m = standalone.exec(text)) !== null) {
    const token = m[1].toUpperCase();
    if (/[A-Z]/.test(token) && /\d/.test(token)) {
      return {
        ref: token,
        start: m.index,
        end: m.index + m[0].length,
      };
    }
  }
  return null;
}

function extractTimeMatch(text: string): { time: string; start: number; end: number } | null {
  const m = /\b(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)\b/i.exec(text);
  if (!m) return null;
  const hh = m[1].padStart(2, '0');
  const mm = m[2];
  return {
    time: `${hh}:${mm}`,
    start: m.index,
    end: m.index + m[0].length,
  };
}

export function parseInput(text: string): ParsedInput {
  const input = text.trim();
  if (!input) {
    return {
      flightNumber: null,
      bookingReference: null,
      hotelName: null,
      hotelPhone: null,
      arrivalTime: null,
    };
  }

  let working = input;
  let hotelPhone: string | null = null;
  let flightNumber: string | null = null;
  let bookingReference: string | null = null;
  let arrivalTime: string | null = null;

  const phoneMatch = extractPhoneMatch(working);
  if (phoneMatch) {
    hotelPhone = phoneMatch.phone;
    working = stripMatchedSpan(working, phoneMatch.start, phoneMatch.end);
    // Remove phone labels right before/after the stripped number
    working = working.replace(
      /(?:,?\s*\b(?:phone|telephone|tel|mobile|call)\b(?:\s*(?:is|number|:|-))?\s*)+/gi,
      ', '
    );
  }

  const timeMatch = extractTimeMatch(working);
  if (timeMatch) {
    arrivalTime = timeMatch.time;
    working = stripMatchedSpan(working, timeMatch.start, timeMatch.end);
  }

  const flightMatch = extractFlightMatch(working);
  if (flightMatch) {
    flightNumber = flightMatch.flightNumber;
    working = stripMatchedSpan(working, flightMatch.start, flightMatch.end);
    // Remove flight phrase labels left behind around the flight number
    working = working.replace(
      /\b(?:my\s+)?flight(?:\s+number)?(?:\s*(?:is|:|-))?\b/gi,
      ' '
    );
  }

  const bookingMatch = extractBookingRefMatch(working);
  if (bookingMatch) {
    bookingReference = bookingMatch.ref;
    working = stripMatchedSpan(working, bookingMatch.start, bookingMatch.end);
  }

  working = working.replace(/\s+/g, ' ').trim();

  let hotelName: string | null = null;

  // Check explicit hotel cue phrases in priority order so ", my hotel is X" always strips "is"
  const cueMatch =
    working.match(/\b(?:my\s+)?hotel(?:\s+name)?\s*(?:is|:|-)\s*(.+)$/i) ??
    working.match(/\b(?:staying\s+at|booking\s+at|hotel\s+at)\s+(.+)$/i) ??
    working.match(/(?:^|[,;\n])\s*(?:my\s+)?hotel\s+(?:(?:is|at)\s+)?(.+)$/i);

  if (cueMatch && cueMatch[1]) {
    const candidate = trimPunctuation(cueMatch[1]);
    if (candidate.length > 0) {
      hotelName = candidate;
    }
  } else {
    // Use remaining text after removing filler words at boundaries
    let remainder = trimPunctuation(working);
    let prev = '';
    while (remainder !== prev) {
      prev = remainder;
      remainder = remainder
        .replace(/^(?:and|my|is|flight|number|phone|im|i'm|i am|flying|landing|arriving|on|to)\b[\s,:-]*/i, '')
        .replace(/[\s,:-]*\b(?:and|my|is|flight|number|phone)\b$/i, '');
      remainder = trimPunctuation(remainder);
    }
    if (remainder.length > 0) {
      hotelName = remainder;
    }
  }

  return {
    flightNumber,
    bookingReference,
    hotelName,
    hotelPhone,
    arrivalTime,
  };
}

export function parseTypedInputs(flightField: string, hotelField: string): ParsedInput {
  const flightTrimmed = flightField.trim();
  const hotelTrimmed = hotelField.trim();

  const parsedFlight = parseInput(flightTrimmed);
  const parsedHotel = parseInput(hotelTrimmed);

  const flightNumber = parsedFlight.flightNumber ?? parsedHotel.flightNumber;
  const bookingReference = parsedFlight.bookingReference ?? parsedHotel.bookingReference;
  const hotelPhone = parsedHotel.hotelPhone ?? parsedFlight.hotelPhone;
  const arrivalTime = parsedHotel.arrivalTime ?? parsedFlight.arrivalTime;

  let hotelName: string | null = null;
  if (hotelTrimmed) {
    const hasHotelCue =
      /\b(?:hotel\s*(?:is|:|-)|staying\s+at|booking\s+at)\b/i.test(hotelTrimmed);
    if (!parsedHotel.flightNumber && !parsedHotel.bookingReference && !parsedHotel.hotelPhone && !parsedHotel.arrivalTime && !hasHotelCue) {
      // User typed only a hotel into the hotel field -> use as is
      hotelName = hotelTrimmed;
    } else {
      hotelName = parsedHotel.hotelName ?? hotelTrimmed;
    }
  } else {
    hotelName = parsedFlight.hotelName;
  }

  return {
    flightNumber,
    bookingReference,
    hotelName,
    hotelPhone,
    arrivalTime,
  };
}

export const EMPTY_EXTRACTED_BOOKING: ExtractedBooking = {
  flightNumber: null,
  bookingReference: null,
  flightDate: null,
  hotelName: null,
  hotelAddress: null,
  hotelPhone: null,
  lateArrivalPolicy: null,
  cancellationPolicy: null,
  receptionNote: null,
  entranceNote: null,
};

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () =>
      reject(new Error('Failed to load image data from your device'));
    reader.readAsDataURL(blob);
  });
}
