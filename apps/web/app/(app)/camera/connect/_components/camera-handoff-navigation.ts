type ReplaceableLocation = Pick<Location, 'replace'>;

export function replaceCurrentLocation(location: ReplaceableLocation, url: string): void {
  location.replace(url);
}
