// Desktop transcription has priority: the laptop becomes active only after the desktop has been confirmed
// unreachable for 60 seconds. An unknown status (null) never counts as desktop silence, and it does not end the laptop's
// work either: once active, only a confirmed answer from the desktop (true) stops the laptop. Before 2026-12-23 one unknown
// check (the Worker or the network did not answer, or the clocks differed by 20 seconds) stopped the laptop in the middle of a
// desktop outage, and taking over again needed another minute of silence and an engine start.
export const SILENCE_MS = 60000;
export class StandbyPolicy {
  constructor() { this.silentSince = null; this.active = false; }
  observe(desktopReady, now) {
    if (this.active) {
      if (desktopReady === true) { this.active = false; this.silentSince = null; }
      return this.active;
    }
    if (desktopReady !== false) { this.silentSince = null; return false; }
    this.silentSince ??= now;
    this.active = now - this.silentSince >= SILENCE_MS;
    return this.active;
  }
}
// The desktop is checked every 60 seconds while it answers or its status is unknown. After an unanswered check, and while
// the laptop transcribes (its lease lasts 25 seconds), the check runs every 15 seconds, so the 60-second silence rule still
// rests on checks 15 seconds apart. Checking every 15 seconds all day made 5,760 Worker requests a day (2026-11-25).
export const checkInterval = (active, desktopReady) => active || desktopReady === false ? 15000 : 60000;
