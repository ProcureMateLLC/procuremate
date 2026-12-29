import { loadLocations, mobileLocationsResponseSchema } from '../locations';
import { locationsResponse } from '../../../test/tracking-fixtures';

it('loads tenant-scoped locations through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(locationsResponse);
  await expect(loadLocations({ client: { get }, signal })).resolves.toEqual(locationsResponse);
  expect(get).toHaveBeenCalledWith('/api/mobile/locations', mobileLocationsResponseSchema, {
    signal,
  });
});
