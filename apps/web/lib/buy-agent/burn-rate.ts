import { analyzeConsumption, type ConsumptionMetadata } from './consumption-coverage';

export interface QuantityChange {
  quantityDelta: number;
  createdAt: Date;
  /** Production selector always supplies this, including explicit unknown coverage. */
  usage?: ConsumptionMetadata;
}

export interface BurnRateResult {
  unitsPerDay: number | null;
  dataPoints: number;
}

export function computeBurnRate(changes: QuantityChange[], windowDays: number): BurnRateResult {
  if (changes.some((c) => c.usage !== undefined)) {
    const result = analyzeConsumption(changes);
    return { unitsPerDay: result.unitsPerDay, dataPoints: result.dataPoints };
  }
  const consumptions = changes.filter((c) => c.quantityDelta < 0);
  const dataPoints = consumptions.length;

  if (changes.length === 0) return { unitsPerDay: null, dataPoints: 0 };
  if (dataPoints === 0) return { unitsPerDay: 0, dataPoints: 0 };
  if (dataPoints < 3) return { unitsPerDay: null, dataPoints };

  const totalConsumed = consumptions.reduce((sum, c) => sum + Math.abs(c.quantityDelta), 0);
  return { unitsPerDay: totalConsumed / windowDays, dataPoints };
}
