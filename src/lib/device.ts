export function isLikelyTouchPhone(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    const coarsePointer = window.matchMedia('(pointer: coarse)').matches;
    const noHover = window.matchMedia('(hover: none)').matches;
    const smallViewport = window.innerWidth > 0 && window.innerWidth <= 900;
    return (coarsePointer || noHover) && smallViewport;
  } catch {
    return false;
  }
}
