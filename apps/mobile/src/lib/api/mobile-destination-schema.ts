import type { MobileDestination } from '@procuremate/shared-types';
import { z } from 'zod';

import { parseMobileDestination } from '../navigation/destination';

export const mobileDestinationSchema = z
  .unknown()
  .transform((value, context): MobileDestination => {
    const destination = parseMobileDestination(value);
    if (destination === null) {
      context.addIssue({ code: 'custom', message: 'Unsupported mobile destination' });
      return z.NEVER;
    }
    return destination;
  });
