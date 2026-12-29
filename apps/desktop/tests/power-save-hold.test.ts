import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { MonitoringPowerHold, type PowerSaveBlockerApi } from '../src/power-save-hold';

class FakeBlocker implements PowerSaveBlockerApi {
  readonly started: string[] = [];
  readonly stopped: number[] = [];
  private nextId = 1;
  private readonly active = new Set<number>();

  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number {
    this.started.push(type);
    const id = this.nextId++;
    this.active.add(id);
    return id;
  }

  stop(id: number): boolean {
    this.stopped.push(id);
    return this.active.delete(id);
  }

  isStarted(id: number): boolean {
    return this.active.has(id);
  }

  get activeCount(): number {
    return this.active.size;
  }
}

describe('MonitoringPowerHold', () => {
  it('holds one app-suspension blocker however often monitoring reports running', () => {
    const blocker = new FakeBlocker();
    const logs: string[] = [];
    const hold = new MonitoringPowerHold(blocker, (message) => logs.push(message));

    hold.update(true);
    hold.update(true);
    hold.update(true);

    expect(blocker.started).toEqual(['prevent-app-suspension']);
    expect(blocker.activeCount).toBe(1);
    expect(hold.held).toBe(true);
    expect(logs).toEqual(['[camera] keeping the computer awake while monitoring runs']);
  });

  it('releases on stop and starts a fresh blocker when monitoring runs again', () => {
    const blocker = new FakeBlocker();
    const hold = new MonitoringPowerHold(blocker);

    hold.update(true);
    hold.update(false);
    hold.update(false);
    hold.release();

    expect(blocker.stopped).toEqual([1]);
    expect(blocker.activeCount).toBe(0);
    expect(hold.held).toBe(false);

    hold.update(true);
    expect(blocker.started).toHaveLength(2);
    expect(blocker.activeCount).toBe(1);
  });

  it('never holds a blocker while monitoring is not wanted', () => {
    const blocker = new FakeBlocker();
    const hold = new MonitoringPowerHold(blocker);

    hold.update(false);
    hold.release();

    expect(blocker.started).toEqual([]);
    expect(blocker.stopped).toEqual([]);
  });

  it('replaces a blocker the system already dropped instead of stacking a second', () => {
    const blocker = new FakeBlocker();
    const hold = new MonitoringPowerHold(blocker);

    hold.update(true);
    blocker.stop(1); // Electron reports it stopped (for example after a crash).
    expect(hold.held).toBe(false);

    hold.update(true);
    expect(blocker.started).toHaveLength(2);
    expect(blocker.activeCount).toBe(1);

    hold.release();
    // Releasing never stops an id twice.
    expect(blocker.stopped).toEqual([1, 2]);
  });
});

describe('Desktop keep-awake wiring', () => {
  const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8');

  function section(start: string, end: string): string {
    const from = mainSource.indexOf(start);
    expect(from).toBeGreaterThanOrEqual(0);
    const to = mainSource.indexOf(end, from + start.length);
    expect(to).toBeGreaterThan(from);
    return mainSource.slice(from, to);
  }

  it('re-evaluates one hold on every status publish and releases it when quitting', () => {
    expect(mainSource.match(/new MonitoringPowerHold\(/g)).toHaveLength(1);
    // Only the hold starts or stops a blocker, so there is never a second id.
    expect(mainSource).not.toContain('powerSaveBlocker.start(');
    expect(section('function publishHelperStatus(', '\n}\n')).toContain(
      'syncMonitoringPowerHold();',
    );
    expect(section('function syncMonitoringPowerHold(', '\n}\n')).toContain(
      '!quitting && helper?.keepsSystemAwake() === true',
    );
    expect(section("app.on('before-quit'", '\n});')).toContain('monitoringPowerHold.release();');
    expect(mainSource).toContain("embeddedHelper.on('status', () => publishHelperStatus());");
  });

  it('logs system suspend and resume before telling the camera runtime', () => {
    const suspend = section("powerMonitor.on('suspend'", 'handlePowerEvent(true)');
    expect(suspend).toContain("log.info('[camera] system suspend');");
    const resume = section("powerMonitor.on('resume'", 'handlePowerEvent(false)');
    expect(resume).toContain("log.info('[camera] system resume');");
  });
});
