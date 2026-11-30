import type { TripBundle, TripPlan } from './types';

const DB_NAME = 'porter-db';
const DB_VERSION = 2;
const STORE_NAME = 'trips';
const BUNDLE_STORE_NAME = 'bundles';
const ACTIVE_KEY = 'active-trip';
const ACTIVE_BUNDLE_KEY = 'active-bundle';
const LS_FALLBACK_KEY = 'porter_active_trip_v1';
const LS_BUNDLE_FALLBACK_KEY = 'porter_active_bundle_v1';
const MAX_JSON_BYTES = 200 * 1024;
export const MAX_BUNDLE_BYTES = 500 * 1024;

function isIndexedDBAvailable(): boolean {
  try {
    return typeof window !== 'undefined' && 'indexedDB' in window && window.indexedDB !== null;
  } catch {
    return false;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(BUNDLE_STORE_NAME)) {
        db.createObjectStore(BUNDLE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open local storage.'));
  });
}

function validatePlan(plan: TripPlan): TripPlan {
  if (!plan || typeof plan !== 'object' || typeof plan.id !== 'string' || !plan.id) {
    throw new Error('Trip plan is missing a valid identifier.');
  }
  const serialized = JSON.stringify(plan);
  const byteLength = new TextEncoder().encode(serialized).length;
  if (byteLength > MAX_JSON_BYTES) {
    throw new Error('Trip plan exceeds the 200KB storage limit.');
  }
  return JSON.parse(serialized) as TripPlan;
}

export function getBundleSizeBytes(bundle: TripBundle): number {
  return new TextEncoder().encode(JSON.stringify(bundle)).length;
}

function validateBundleSize(bundle: TripBundle): TripBundle {
  if (!bundle || typeof bundle !== 'object' || typeof bundle.tripId !== 'string' || !bundle.tripId) {
    throw new Error('Trip bundle is missing a valid trip identifier.');
  }
  const serialized = JSON.stringify(bundle);
  const byteLength = new TextEncoder().encode(serialized).length;
  if (byteLength > MAX_BUNDLE_BYTES) {
    throw new Error('Trip bundle exceeds the 500KB offline storage limit.');
  }
  return JSON.parse(serialized) as TripBundle;
}

function isExpired(plan: { expiresAt: string | null }): boolean {
  if (!plan.expiresAt) return false;
  const expiryMs = Date.parse(plan.expiresAt);
  if (Number.isNaN(expiryMs)) return false;
  return Date.now() > expiryMs;
}

function saveToLocalStorage(plan: TripPlan): void {
  try {
    window.localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(plan));
  } catch {
    // Ignore quota errors in restricted modes
  }
}

function loadFromLocalStorage(): TripPlan | null {
  try {
    const raw = window.localStorage.getItem(LS_FALLBACK_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as TripPlan;
  } catch {
    return null;
  }
}

function clearFromLocalStorage(): void {
  try {
    window.localStorage.removeItem(LS_FALLBACK_KEY);
  } catch {
    // Ignore
  }
}

function saveBundleToLocalStorage(bundle: TripBundle): void {
  try {
    window.localStorage.setItem(LS_BUNDLE_FALLBACK_KEY, JSON.stringify(bundle));
  } catch {
    // Ignore quota errors in restricted modes
  }
}

function loadBundleFromLocalStorage(): TripBundle | null {
  try {
    const raw = window.localStorage.getItem(LS_BUNDLE_FALLBACK_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as TripBundle;
  } catch {
    return null;
  }
}

function clearBundleFromLocalStorage(): void {
  try {
    window.localStorage.removeItem(LS_BUNDLE_FALLBACK_KEY);
  } catch {
    // Ignore
  }
}

async function syncTripAndBundleToFirestore(
  tripId: string,
  payload: { plan?: TripPlan; bundle?: TripBundle }
): Promise<void> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    const fbModule = await import('./firebase');
    const state = await fbModule.initFirebase();
    if (!state.db) return;
    const uid = await fbModule.ensureFirestoreAuthUser();
    const { doc, setDoc } = await import('firebase/firestore');
    const docRef = doc(state.db, 'trips', tripId);
    const updateData: Record<string, unknown> = {
      tripId,
      updatedAt: new Date().toISOString(),
    };
    if (uid) {
      updateData.uid = uid;
    }
    if (payload.plan) {
      updateData.flightNumber = payload.plan.flight.number;
      updateData.airportIata = payload.plan.airport.iata;
      updateData.airportName = payload.plan.airport.name;
      updateData.hotelName = payload.plan.hotel.name;
      updateData.hotelAddress = payload.plan.hotel.address;
      updateData.landingLocalISO = payload.plan.flight.landingLocalISO;
      updateData.plan = payload.plan;
    }
    if (payload.bundle) {
      updateData.bundle = payload.bundle;
    }
    await setDoc(docRef, updateData, { merge: true });
  } catch {
    // Never fail local persistence if Firestore rules/network reject
  }
}

export async function savePlan(plan: TripPlan): Promise<TripPlan> {
  const validPlan = validatePlan(plan);
  saveToLocalStorage(validPlan);

  if (isIndexedDBAvailable()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.put(validPlan, ACTIVE_KEY);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('Could not save trip.'));
        };
      });
    } catch {
      // localStorage fallback already written
    }
  }

  void syncTripAndBundleToFirestore(validPlan.id, { plan: validPlan });
  return validPlan;
}

export async function loadPlan(): Promise<TripPlan | null> {
  let plan: TripPlan | null = null;

  if (isIndexedDBAvailable()) {
    try {
      const db = await openDatabase();
      plan = await new Promise<TripPlan | null>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(ACTIVE_KEY);
        req.onsuccess = () => {
          db.close();
          resolve((req.result as TripPlan | undefined) ?? null);
        };
        req.onerror = () => {
          db.close();
          reject(req.error);
        };
      });
    } catch {
      plan = loadFromLocalStorage();
    }
  } else {
    plan = loadFromLocalStorage();
  }

  if (!plan) {
    plan = loadFromLocalStorage();
  }

  if (!plan) return null;

  if (isExpired(plan)) {
    await clearPlan();
    return null;
  }

  return plan;
}

async function deleteTripFromFirestore(tripId: string): Promise<void> {
  if (!tripId) return;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    const fbModule = await import('./firebase');
    const state = await fbModule.initFirebase();
    if (!state.db) return;
    await fbModule.ensureFirestoreAuthUser();
    const { doc, deleteDoc } = await import('firebase/firestore');
    const docRef = doc(state.db, 'trips', tripId);
    await Promise.race([
      deleteDoc(docRef),
      new Promise<void>((resolve) => setTimeout(resolve, 4000)),
    ]);
  } catch {
    // Never fail local deletion if Firestore rules/network reject
  }
}

export async function clearPlan(tripId?: string): Promise<void> {
  const targetTripId = tripId ?? loadFromLocalStorage()?.id ?? loadBundleFromLocalStorage()?.tripId ?? null;
  clearFromLocalStorage();
  clearBundleFromLocalStorage();
  if (targetTripId) {
    savePickedRouteId(targetTripId, null);
  }

  if (isIndexedDBAvailable()) {
    try {
      const db = await openDatabase();
      const stores = [STORE_NAME];
      if (db.objectStoreNames.contains(BUNDLE_STORE_NAME)) {
        stores.push(BUNDLE_STORE_NAME);
      }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore(STORE_NAME).delete(ACTIVE_KEY);
        if (db.objectStoreNames.contains(BUNDLE_STORE_NAME)) {
          tx.objectStore(BUNDLE_STORE_NAME).delete(ACTIVE_BUNDLE_KEY);
        }
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      });
    } catch {
      // Ignore IndexedDB errors on clear
    }
  }

  if (targetTripId) {
    await deleteTripFromFirestore(targetTripId);
  }
}

export async function replacePlan(buildNext: () => Promise<TripPlan> | TripPlan): Promise<TripPlan> {
  const nextPlan = validatePlan(await buildNext());
  return savePlan(nextPlan);
}

export async function saveBundle(bundle: TripBundle): Promise<TripBundle> {
  const validBundle = validateBundleSize(bundle);
  saveBundleToLocalStorage(validBundle);

  if (isIndexedDBAvailable()) {
    try {
      const db = await openDatabase();
      if (db.objectStoreNames.contains(BUNDLE_STORE_NAME)) {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(BUNDLE_STORE_NAME, 'readwrite');
          tx.objectStore(BUNDLE_STORE_NAME).put(validBundle, ACTIVE_BUNDLE_KEY);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error ?? new Error('Could not save trip bundle.'));
          };
        });
      } else {
        db.close();
      }
    } catch {
      // localStorage fallback already written
    }
  }

  void syncTripAndBundleToFirestore(validBundle.tripId, { bundle: validBundle });
  return validBundle;
}

export async function loadBundle(expectedTripId?: string): Promise<TripBundle | null> {
  let bundle: TripBundle | null = null;

  if (isIndexedDBAvailable()) {
    try {
      const db = await openDatabase();
      if (db.objectStoreNames.contains(BUNDLE_STORE_NAME)) {
        bundle = await new Promise<TripBundle | null>((resolve, reject) => {
          const tx = db.transaction(BUNDLE_STORE_NAME, 'readonly');
          const req = tx.objectStore(BUNDLE_STORE_NAME).get(ACTIVE_BUNDLE_KEY);
          req.onsuccess = () => {
            db.close();
            resolve((req.result as TripBundle | undefined) ?? null);
          };
          req.onerror = () => {
            db.close();
            reject(req.error);
          };
        });
      } else {
        db.close();
      }
    } catch {
      bundle = loadBundleFromLocalStorage();
    }
  } else {
    bundle = loadBundleFromLocalStorage();
  }

  if (!bundle) {
    bundle = loadBundleFromLocalStorage();
  }

  if (!bundle) return null;
  if (isExpired(bundle)) {
    await clearBundle();
    return null;
  }
  if (expectedTripId && bundle.tripId !== expectedTripId) {
    return null;
  }

  return bundle;
}

export async function clearBundle(): Promise<void> {
  clearBundleFromLocalStorage();

  if (!isIndexedDBAvailable()) {
    return;
  }

  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(BUNDLE_STORE_NAME)) {
      db.close();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BUNDLE_STORE_NAME, 'readwrite');
      tx.objectStore(BUNDLE_STORE_NAME).delete(ACTIVE_BUNDLE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

const PICKED_ROUTE_PREFIX = 'porter_picked_route_v1_';

export function savePickedRouteId(planId: string, routeId: string | null): void {
  try {
    if (!planId) return;
    if (routeId) {
      window.localStorage.setItem(`${PICKED_ROUTE_PREFIX}${planId}`, routeId);
    } else {
      window.localStorage.removeItem(`${PICKED_ROUTE_PREFIX}${planId}`);
    }
  } catch {
    // Ignore storage errors
  }
}

export function loadPickedRouteId(planId: string): string | null {
  try {
    if (!planId) return null;
    return window.localStorage.getItem(`${PICKED_ROUTE_PREFIX}${planId}`);
  } catch {
    return null;
  }
}

