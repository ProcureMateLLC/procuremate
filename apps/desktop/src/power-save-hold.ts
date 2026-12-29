/**
 * Keeps the computer from idling to sleep while camera monitoring is meant to run.
 *
 * PM-619: a Mac that idles to sleep tells the Helper the system is suspended, and
 * the camera then reports neither frames nor failures until someone uses the
 * computer. `prevent-app-suspension` blocks only idle system sleep: the display
 * may still turn off, and closing a laptop lid still sleeps the computer.
 */

/** The part of Electron's `powerSaveBlocker` this module uses. */
export interface PowerSaveBlockerApi {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): boolean | void;
  isStarted(id: number): boolean;
}

export class MonitoringPowerHold {
  private blockerId: number | null = null;

  constructor(
    private readonly blocker: PowerSaveBlockerApi,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /** Whether a blocker is currently held. */
  get held(): boolean {
    return this.blockerId !== null && this.blocker.isStarted(this.blockerId);
  }

  /** Hold one blocker while `wanted` is true and release it otherwise. Idempotent. */
  update(wanted: boolean): void {
    if (wanted) this.hold();
    else this.release();
  }

  private hold(): void {
    if (this.held) return;
    this.blockerId = this.blocker.start('prevent-app-suspension');
    this.log('[camera] keeping the computer awake while monitoring runs');
  }

  /** Release the blocker if one is held; safe to call any number of times. */
  release(): void {
    const id = this.blockerId;
    if (id === null) return;
    this.blockerId = null;
    if (this.blocker.isStarted(id)) this.blocker.stop(id);
    this.log('[camera] computer may sleep again: monitoring is not running');
  }
}
