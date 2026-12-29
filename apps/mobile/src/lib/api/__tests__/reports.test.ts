import { loadReports, mobileReportsPageSchema } from '../reports';

it('loads reports through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(undefined);
  await loadReports({ client: { get }, signal });
  expect(get).toHaveBeenCalledWith('/api/mobile/reports', mobileReportsPageSchema, { signal });
});
