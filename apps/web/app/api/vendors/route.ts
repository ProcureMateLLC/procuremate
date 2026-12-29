import type { NextRequest } from 'next/server';
import { createVendor } from '@/lib/vendor-universe/manage-http';
export { listVendors as GET } from '@/lib/vendor-universe/manage-http';
export function POST(request: NextRequest) {
  return createVendor(request);
}
